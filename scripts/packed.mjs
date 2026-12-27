import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = await mkdtemp(join(tmpdir(), 'ossie-consumer-'));
const run = (file, ...args) => execFileSync(file, args, { cwd, encoding: 'utf8' });
const bin = (name) => join(cwd, 'node_modules/.bin', name);
try {
  const info = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', cwd], { encoding: 'utf8' }),
  )[0];
  for (const required of [
    'dist/index.d.ts',
    'dist/cli.js',
    'dist/rest.js',
    'schemas/ossie-schema.json',
    'examples/sales.mjs',
    'NOTICE',
    'LICENSE',
  ])
    assert.ok(
      info.files.some((item) => item.path === required),
      required,
    );
  assert.ok(info.files.every((item) => !item.path.startsWith('test/') && !item.path.startsWith('src/')));
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', 'install', '--no-fund', '--no-audit', './' + info.filename, 'typescript', '@types/node');
  await copyFile('test/consumer.mts', join(cwd, 'consumer.mts'));
  run(
    bin('tsc'),
    '--strict',
    '--module',
    'nodenext',
    '--target',
    'es2023',
    '--types',
    'node',
    'consumer.mts',
  );
  run(process.execPath, 'consumer.mjs');
  assert.match(run(bin('ossie'), '--help'), /ossie query/);
  assert.match(
    run(bin('ossie'), 'validate', 'node_modules/ossie-typescript/examples/sales.ossie.yaml'),
    / valid/,
  );
  run('npm', 'install', '--no-fund', '--no-audit', '@duckdb/node-api');
  const rows = JSON.parse(run(process.execPath, 'node_modules/ossie-typescript/examples/sales.mjs'));
  assert.deepEqual(
    rows.map((row) => row.net),
    [65, -7, 30],
  );
  console.log('Packed consumer, types, CLI, catalog and DuckDB example passed (' + info.size + ' bytes)');
} finally {
  await rm(cwd, { recursive: true, force: true });
}
