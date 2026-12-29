import {
  VERSION,
  compileQuery,
  parseModel,
  serializeDocument,
  type SemanticModel,
  type Expression,
  type WideQuery,
} from 'ossie-typescript';
import { duckdbExecutor, runSql, type Connection, type DuckDBOptions } from 'ossie-typescript/duckdb';
import { OssieClient, createCatalog } from 'ossie-typescript/rest';
const model = {
  version: VERSION,
  name: 'retail',
  datasets: [{ name: 'cart', source: 'cart', metrics: [{ name: 'items', expression: { sql: 'COUNT(*)' } }] }],
} satisfies SemanticModel;
const query = { metrics: ['cart.items'] } as const satisfies WideQuery;
const sql: string = compileQuery(parseModel(serializeDocument(model)), query).sql;
if (!sql.includes('COUNT(*)')) throw new Error(sql);
const client = new OssieClient('https://catalog.example', { fetch: createCatalog() });
const created = await client.createModel(model);
if ((await client.getModel(model.name, created.etag)) !== null)
  throw new Error('Expected cached representation');
export const executor = (db: Connection) => duckdbExecutor(db);
const exact = { numericMode: 'exact' } satisfies DuckDBOptions;
export const exactExecutor = (db: Connection) => duckdbExecutor(db, exact);
export const exactResult = (db: Connection) => runSql(db, sql, exact);
// @ts-expect-error An expression needs at least one representation.
export const empty: Expression = {};
// @ts-expect-error A metric alias carries a metric reference.
export const wrong: WideQuery = { metrics: [{ field: 'cart.items', alias: 'count' }] };
