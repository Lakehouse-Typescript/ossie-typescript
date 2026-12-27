import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { parseDocument, parseModel, parseLegacy, serializeDocument } from '../dist/codec.js';
import { parseExpression } from '../dist/expression.js';
import { compileQuery, executeQuery } from '../dist/wide.js';
import { migrateLegacy } from '../dist/legacy.js';
import { runSql, duckdbExecutor } from '../dist/duckdb.js';

const provided = process.argv[2] ?? process.env.OSSIE_ROOT;
const root = provided ? resolve(provided) : mkdtempSync(join(tmpdir(), 'ossie-upstream-'));
const read = (path) => readFileSync(join(root, path), 'utf8');
const revision = 'f04ba81e3ba6ada74d7f19208af8709bedb10252';
function git(...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}
if (!provided) {
  process.on('exit', () => rmSync(root, { recursive: true, force: true }));
  git('init', '--quiet');
  git(
    'fetch',
    '--quiet',
    '--depth=1',
    '--no-tags',
    'https://github.com/apache/ossie.git',
    revision,
    'refs/tags/osi-0.1.1-rc1:refs/tags/osi-0.1.1-rc1',
  );
  git('checkout', '--quiet', '--detach', revision);
}
const head = git('rev-parse', 'HEAD');
assert.equal(git('rev-parse', 'osi-0.1.1-rc1^{commit}'), 'faf581054dcf7964d5fe0ceae7d6f415c8ce32a5');
console.log('Apache Ossie', head);
if (head !== revision) console.warn('Expected revision', revision);
for (const file of ['core-spec/ossie-schema.json', 'ontology/ontology.json', 'ontology/mapping.json']) {
  assert.deepEqual(
    JSON.parse(read(file)),
    JSON.parse(readFileSync('schemas/' + file.split('/').at(-1), 'utf8')),
  );
}
const tag = 'osi-0.1.1-rc1:';
assert.deepEqual(
  JSON.parse(git('show', tag + 'core-spec/osi-schema.json')),
  JSON.parse(readFileSync('schemas/osi-schema.json', 'utf8')),
);
const legacy = parseLegacy(git('show', tag + 'examples/tpcds_semantic_model.yaml'));
assert.deepEqual(parseLegacy(serializeDocument(legacy)), legacy);
assert.equal(
  migrateLegacy(legacy, { promoteAnsiSql: true, declareKeyFields: true }).length,
  legacy.semantic_model.length,
);
console.log('Legacy TPC-DS round trip and migration passed');
for (const kind of ['valid', 'invalid']) {
  const inputs = read('compliance/expressions/' + kind + '.txt')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
  for (const s of inputs) {
    if (kind === 'valid') parseExpression(s);
    else assert.throws(() => parseExpression(s), SyntaxError, s);
  }
  if (head === revision) assert.equal(inputs.length, kind === 'valid' ? 95 : 93);
  console.log(inputs.length, kind, 'expressions passed');
}
const examples = globSync(['examples/*.{yaml,json}', 'compliance/**/*.ossie.yaml'], { cwd: root });
for (const path of examples) {
  const text = read(path);
  const doc = parseDocument(text);
  if ('ontology_ref' in doc) {
    const load = (ref) => parseDocument(read('examples/' + ref.iri));
    parseDocument(text, { model: load(doc.semantic_model_ref), ontology: load(doc.ontology_ref) });
  }
  for (const format of ['json', 'yaml'])
    assert.deepEqual(parseDocument(serializeDocument(doc, format)), doc, path);
}
if (head === revision) assert.equal(examples.length, 37);
console.log(examples.length, 'documents passed both round trips');
function parseCell(text) {
  if (!text) return null;
  if (text === '""') return '';
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}
function sortRows(rows) {
  return [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
function compareResult(actual, expected, ordered) {
  const rows = expected
    .trim()
    .split(/\n\s*\n/)[0]
    .split('\n')
    .filter((line) => line.startsWith('|') && line.endsWith('|'))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((v) => v.trim()),
    );
  const header = rows.shift();
  assert.ok(header, 'Missing expected result table');
  assert.deepEqual(actual.columns, header);
  const values = rows.map((row) => row.map(parseCell));
  const received = ordered ? actual.rows : sortRows(actual.rows);
  const wanted = ordered ? values : sortRows(values);
  assert.equal(received.length, wanted.length);
  for (const [i, row] of wanted.entries())
    for (const [j, cell] of row.entries()) {
      const value = received[i][j];
      assert.deepEqual(
        value,
        cell,
        'Row ' + i + ', column ' + header[j] + ': ' + JSON.stringify(value) + ' vs ' + JSON.stringify(cell),
      );
    }
}
const db = await DuckDBInstance.create(':memory:'),
  conn = await db.connect();
const loaded = new Set();
const failures = [];
async function runSuite(folder, compileSql) {
  const dir = 'compliance/' + folder + '/';
  let total = 0,
    passed = 0;
  for (const file of readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.ost'))
    .sort()) {
    const text = read(dir + file);
    const fixture = text.match(/^connect\("(.+?)"\)/m)[1];
    if (!loaded.has(fixture)) {
      await conn.run(read(dir + fixture + '/' + fixture + '.sql'));
      loaded.add(fixture);
    }
    const initial = parseModel(read(dir + text.match(/^modelFile\("[^"]+", "(.+?)"\)/m)[1]));
    const models = new Map([[initial.name, initial]]);
    const cases = [
      ...text.matchAll(/^(executeLower|executeJson|executeExpand|modelInline)\(([\s\S]*?)\);\s*$/gm),
    ];
    assert.equal(cases.length, text.match(/^execute\w+\(|^modelInline\(/gm).length);
    for (const [i, match] of cases.entries()) {
      const [, action, body] = match;
      if (action === 'modelInline') {
        const inline = parseModel(body.split('{_|')[1].split('|_}')[0]);
        models.set(inline.name, inline);
        continue;
      }
      total++;
      const output = text.slice(match.index + match[0].length, cases[i + 1]?.index).trim();
      const error = output.match(/^> error: ([^\n]+)/)?.[1];
      const query = action === 'executeExpand' ? body.trim() : JSON.parse(body.slice(body.indexOf('{')));
      const schema =
        action === 'executeExpand'
          ? body.match(/\b(?:FROM|JOIN)\s+([a-zA-Z_]\w*)\./i)?.[1]
          : JSON.parse(body.slice(0, body.indexOf(',')));
      const model = schema ? models.get(schema) : initial;
      assert.ok(model, 'Expected a loaded model for ' + schema);
      const id = file + ' #' + (i + 1);
      let sql;
      try {
        let result;
        try {
          if (action === 'executeJson') result = await executeQuery(model, query, duckdbExecutor(conn));
          else {
            sql =
              action === 'executeExpand'
                ? compileSql(model, query, { allowQuerySources: true })
                : compileQuery(model, query).sql;
            const reader = await conn.runAndReadAll(sql);
            const approx = reader.columnTypes().map((t) => ['FLOAT', 'DOUBLE'].includes(t.toString()));
            result = await runSql({ runAndReadAll: async () => reader }, sql);
            if (text.includes('set("doubleDigits", 2)'))
              for (const row of result.rows)
                for (const [j, v] of row.entries())
                  if (approx[j] && typeof v === 'number') row[j] = Number(v.toFixed(2));
          }
        } catch (e) {
          if (!error) throw e;
          if (action === 'executeExpand') {
            if (error.includes('join keys')) assert.match(e.message, /JOIN keys/);
            else if (error.includes('through a join')) assert.match(e.message, /Evaluate .* with AGG/);
            else if (error.startsWith('cannot evaluate AGG')) assert.match(e.message, /Unknown relation/);
            else assert.fail('Unrecognized relational error expectation ' + error);
          } else assert.equal(e.code, error.split(':')[0], e.message);
          passed++;
          continue;
        }
        assert.equal(error, undefined, 'Expected error ' + error);
        if (action === 'executeJson') {
          const expected = JSON.parse(output.split('{_|')[1].split('|_}')[0]);
          assert.deepEqual(result.columns, expected.columns);
          assert.deepEqual(sortRows(result.rows), sortRows(expected.rows));
        } else {
          assert.match(output, /\|_?} : string/, id);
          compareResult(result, output.split(/\|_?} : string/)[1], action === 'executeExpand');
        }
        passed++;
      } catch (e) {
        failures.push(id);
        console.error(id, e.message.slice(0, 450));
        if (process.env.VERBOSE) console.error(query, sql);
      }
    }
  }
  console.log(folder, passed + '/' + total, 'passed');
  if (head === revision) assert.equal(total, folder === 'wide_table' ? 67 : 85);
  else assert.ok(total > 0);
}
try {
  await runSuite('wide_table');
  await runSuite('query', (await import('../dist/relational.js')).compileRelational);
} finally {
  conn.closeSync();
  db.closeSync();
}
if (failures.length) process.exitCode = 1;
