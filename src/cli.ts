#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  compileRelational,
  compileQuery,
  decode,
  executeQuery,
  inspectModel,
  migrateLegacy,
  OssieError,
  parseDocument,
  parseLegacy,
  parseModel,
  parseOntology,
  serializeDocument,
  validateDocument,
  type WideQuery,
} from './index.js';
import { duckdbExecutor, runSql } from './duckdb.js';
import pkg from '../package.json' with { type: 'json' };

const help = `Usage: ossie <command> [options]

Work with semantic models.

  ossie validate FILE... [--json] [--ontology FILE --model FILE]
  ossie format FILE [--json]
  ossie migrate FILE [--out-dir DIR] [--promote-ansi] [--declare-keys] [--json]
  ossie inspect MODEL
  ossie sql MODEL QUERY
  ossie explain MODEL QUERY
  ossie query MODEL QUERY --database FILE
  ossie expand MODEL SELECT
  ossie run MODEL SELECT --database FILE

  -h, --help     Show this help
  -v, --version  Print the installed version

Example:
  ossie validate ./model.yaml --json

Use - to read one input from stdin. QUERY is a JSON or YAML query file.
SELECT is a trusted SQL file. Add --allow-query-sources for trusted SELECT sources.
query and run use @duckdb/node-api with a read-only database.`;
const read = (file: string) => readFileSync(file === '-' ? 0 : file, 'utf8');
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
function usage(message: string): never {
  throw new OssieError('E_USAGE', message + '\n' + help);
}
async function main() {
  const {
    values: v,
    positionals: [command, ...args],
  } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      json: { type: 'boolean' },
      database: { type: 'string' },
      'out-dir': { type: 'string' },
      'promote-ansi': { type: 'boolean' },
      'declare-keys': { type: 'boolean' },
      'allow-query-sources': { type: 'boolean' },
      ontology: { type: 'string' },
      model: { type: 'string' },
    },
  });
  if (v.version) {
    console.log(pkg.version);
    return;
  }
  if (v.help || !command || command === 'help') {
    console.log(help);
    return;
  }
  if (!args.length || args.filter((a) => a === '-').length > 1) usage('Check the input paths');
  const format = v.json ? 'json' : 'yaml';
  if (command === 'validate') {
    const opts = {
      ...(v.ontology ? { ontology: parseOntology(read(v.ontology)) } : {}),
      ...(v.model ? { model: parseModel(read(v.model)) } : {}),
    };
    const results = args.map((file) => {
      try {
        return {
          file,
          ...validateDocument(decode(read(file), file.endsWith('.json') ? 'json' : undefined), opts),
        };
      } catch (e) {
        return {
          file,
          valid: false,
          diagnostics: [
            {
              path: '',
              code: e instanceof OssieError ? e.code : 'E_FILE',
              severity: 'error',
              message: (e as Error).message,
            },
          ],
        };
      }
    });
    if (v.json) print(results);
    else
      for (const result of results) {
        console.log(result.file + ' ' + (result.valid ? 'valid' : 'invalid'));
        for (const d of result.diagnostics)
          console.log('  ' + d.code + ' ' + (d.path || '/') + ' ' + d.message);
      }
    if (results.some((r) => !r.valid)) process.exitCode = 1;
    return;
  }
  const single = ['format', 'migrate', 'inspect'];
  if (![...single, 'query', 'sql', 'explain', 'run', 'expand'].includes(command))
    usage('Unknown command ' + command);
  if (args.length !== (single.includes(command) ? 1 : 2)) usage('Check the number of input paths');
  const text = read(args[0]!);
  if (command === 'format') {
    process.stdout.write(serializeDocument(parseDocument(text), format));
    return;
  }
  if (command === 'migrate') {
    const models = migrateLegacy(parseLegacy(text), {
      promoteAnsiSql: !!v['promote-ansi'],
      declareKeyFields: !!v['declare-keys'],
    });
    const dir = v['out-dir'];
    if (!dir) {
      if (models.length > 1) usage('Use --out-dir to save each model');
      process.stdout.write(serializeDocument(models[0]!, format));
      return;
    }
    const files = models.map((model, i) => ({
      path: join(dir, String(i + 1) + '-' + model.name.replace(/[^a-zA-Z0-9_-]/g, '_') + '.ossie.' + format),
      content: serializeDocument(model, format),
    }));
    for (const file of files)
      if (existsSync(file.path)) throw new OssieError('E_EXISTS', 'File already exists ' + file.path);
    mkdirSync(dir, { recursive: true });
    for (const file of files) writeFileSync(file.path, file.content, { flag: 'wx' });
    print(files.map((f) => f.path));
    return;
  }
  const model = parseModel(text);
  if (command === 'inspect') {
    print(inspectModel(model));
    return;
  }
  const options = { allowQuerySources: !!v['allow-query-sources'] };
  const input = read(args[1]!);
  const relational = command === 'expand' || command === 'run';
  const query = relational ? undefined : (decode(input) as WideQuery);
  if (command === 'expand') {
    console.log(compileRelational(model, input, options));
    return;
  }
  if (command === 'sql' || command === 'explain') {
    const plan = compileQuery(model, query!, options);
    if (command === 'sql') console.log(plan.sql);
    else print(plan);
    return;
  }
  if (!v.database) usage('Choose an existing DuckDB database with --database');
  const { DuckDBInstance } = await import('@duckdb/node-api').catch(() => {
    throw new OssieError('E_DRIVER', 'Install @duckdb/node-api to execute queries');
  });
  const db = await DuckDBInstance.create(v.database, {
    access_mode: 'READ_ONLY',
    enable_external_access: 'false',
  });
  try {
    const conn = await db.connect();
    try {
      print(
        relational
          ? await runSql(conn, compileRelational(model, input, options))
          : await executeQuery(model, query!, duckdbExecutor(conn), options),
      );
    } finally {
      conn.closeSync();
    }
  } finally {
    db.closeSync();
  }
}
main().catch((e: unknown) => {
  if (e instanceof Error && 'code' in e && e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const message = e.message.split('. To specify a positional argument')[0];
    console.error(`ossie: ${message}\nRun ossie --help for usage.`);
  } else {
    console.error(
      e instanceof OssieError ? e.code + ' ' + e.message : e instanceof Error ? e.message : String(e),
    );
  }
  process.exitCode = e instanceof OssieError && e.code === 'E_USAGE' ? 2 : 1;
});
