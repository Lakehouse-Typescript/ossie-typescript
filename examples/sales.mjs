// Run `npm run demo` from the repository root.

import { readFileSync } from 'node:fs';
import { DuckDBInstance } from '@duckdb/node-api';
import { parseModel, executeQuery } from 'ossie-typescript';
import { duckdbExecutor } from 'ossie-typescript/duckdb';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const model = parseModel(read('sales.ossie.yaml'));
const query = JSON.parse(read('query.json'));
const db = await DuckDBInstance.create(':memory:');
try {
  const connection = await db.connect();
  try {
    await connection.run(read('data.sql'));
    const result = await executeQuery(model, query, duckdbExecutor(connection));
    console.log(
      JSON.stringify(
        result.rows.sort((a, b) => a.region.localeCompare(b.region)),
        null,
        2,
      ),
    );
  } finally {
    connection.closeSync();
  }
} finally {
  db.closeSync();
}
