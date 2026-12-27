import { readFileSync } from 'node:fs';
import { DuckDBInstance } from '@duckdb/node-api';
import { parseModel } from 'ossie-typescript';
export const example = (file) => readFileSync(new URL('../examples/' + file, import.meta.url), 'utf8');
export const sales = () => parseModel(example('sales.ossie.yaml'));
export const query = JSON.parse(example('query.json'));
export const expected = [
  { region: 'EAST', orders: 2, net: 65 },
  { region: 'NORTH', orders: 0, net: -7 },
  { region: 'WEST', orders: 1, net: 30 },
];
export const byRegion = (a, b) => a.region.localeCompare(b.region);
export async function seed(path = ':memory:') {
  const db = await DuckDBInstance.create(path);
  const connection = await db.connect();
  const close = () => {
    connection.closeSync();
    db.closeSync();
  };
  try {
    await connection.run(example('data.sql'));
  } catch (e) {
    close();
    throw e;
  }
  return { connection, close };
}
