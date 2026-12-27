import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { byRegion, expected, seed, sales } from './fixture.mjs';
const model = 'examples/sales.ossie.yaml',
  query = 'examples/query.json',
  select = 'examples/payments.sql';
function cli(args, input, code = 0) {
  const r = spawnSync(process.execPath, ['dist/cli.js', ...args], { input, encoding: 'utf8' });
  assert.equal(r.status, code, r.stderr + ' ' + r.stdout);
  return r;
}
test('CLI help, validation, inspection, SQL and standard input', () => {
  assert.match(cli(['--help']).stdout, /ossie query/);
  assert.match(cli(['--version']).stdout, /^0\.1\.0/);
  assert.deepEqual(JSON.parse(cli(['format', model, '--json']).stdout), sales());
  const invalid = cli(['validate', model, '-', '--json'], 'version: unknown', 1);
  assert.deepEqual(
    JSON.parse(invalid.stdout).map((d) => d.valid),
    [true, false],
  );
  assert.equal(JSON.parse(cli(['inspect', model]).stdout).portableMembers, 11);
  assert.equal(JSON.parse(cli(['explain', model, query]).stdout).branches.length, 2);
  assert.match(cli(['sql', model, query]).stdout, /LEFT JOIN/);
  assert.match(cli(['expand', model, select]).stdout, /list_aggregate/);
  assert.match(cli(['sql', model, '-'], 'metrics: [missing]', 1).stderr, /E_NAME_NOT_FOUND/);
  assert.match(cli(['missing', model], undefined, 2).stderr, /E_USAGE/);
});
test('CLI uses a read-only database for wide and relational queries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ossie-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'shop.duckdb');
  const fixture = await seed(database);
  fixture.close();
  const rows = JSON.parse(cli(['query', model, query, '--database', database]).stdout).rows;
  assert.deepEqual(rows.sort(byRegion), expected);
  assert.deepEqual(JSON.parse(cli(['run', model, select, '--database', database]).stdout).rows, [
    [1, 80, 15],
    [2, 30, null],
    [null, null, 7],
  ]);
});
test('CLI migration writes every model and protects existing files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ossie-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = JSON.stringify({
    version: '0.1.1',
    semantic_model: ['shop', '../shop'].map((name) => ({ name, datasets: [{ name: 'x', source: 'x' }] })),
  });
  const files = JSON.parse(cli(['migrate', '-', '--out-dir', dir, '--json'], legacy).stdout);
  assert.equal(readdirSync(dir).length, 2);
  assert.equal(JSON.parse(readFileSync(files[1], 'utf8')).name, '../shop');
  assert.match(cli(['migrate', '-', '--out-dir', dir, '--json'], legacy, 1).stderr, /E_EXISTS/);
  assert.match(cli(['migrate', '-'], legacy, 2).stderr, /--out-dir/);
});
