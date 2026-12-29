import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeQuery, VERSION } from 'ossie-typescript';
import { duckdbExecutor, runSql } from 'ossie-typescript/duckdb';
import { seed } from './fixture.mjs';

const exact = { numericMode: 'exact' };
const rangeError = { code: 'E_RESULT_RANGE' };

test('grouped results preserve adjacent BIGINT IDs, exact totals and nulls through JSON', async (t) => {
  const { connection, close } = await seed();
  t.after(close);
  await connection.run(`
    CREATE TABLE receipts(id BIGINT, amount DECIMAL(23,4));
    INSERT INTO receipts VALUES
      (9007199254740993, 1234567890123456789.1234), (9007199254740993, 0.0006),
      (9007199254740992, -1), (1, NULL), (NULL, 2)`);
  const model = {
    version: VERSION,
    name: 'shop',
    datasets: [
      {
        name: 'receipts',
        source: 'receipts',
        fields: [
          { name: 'id', expression: { sql: 'id' }, datatype: 'Integer' },
          { name: 'amount', expression: { sql: 'amount' }, datatype: 'Decimal' },
        ],
        metrics: [{ name: 'total', expression: { sql: 'SUM(amount)' }, datatype: 'Decimal' }],
      },
    ],
  };
  const query = {
    dimensions: [{ field: 'receipts.id', alias: 'id' }],
    metrics: [{ metric: 'receipts.total', alias: 'total' }],
  };
  await assert.rejects(executeQuery(model, query, duckdbExecutor(connection)), rangeError);
  const { rows } = await executeQuery(model, query, duckdbExecutor(connection, exact));
  const sorted = rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  assert.deepEqual(JSON.parse(JSON.stringify(sorted)), [
    { id: '1', total: null },
    { id: '9007199254740992', total: '-1.0000' },
    { id: '9007199254740993', total: '1234567890123456789.1240' },
    { id: null, total: '2.0000' },
  ]);
});

test('exact conversion follows the SQL column type and keeps finite floats numeric', async (t) => {
  const { connection, close } = await seed();
  t.after(close);
  const { rows } = await runSql(
    connection,
    `
    SELECT 18446744073709551615::UBIGINT, 123456789012345678901234567890::HUGEINT,
      42::INTEGER, 1.25::DOUBLE, '007.30', 0::DECIMAL(12,2), TIME '09:10:00',
      NULL::BIGINT, NULL::DECIMAL(9,4), [1.20::DECIMAL(4,2)]`,
    exact,
  );
  assert.deepEqual(rows, [
    [
      '18446744073709551615',
      '123456789012345678901234567890',
      42,
      1.25,
      '007.30',
      '0.00',
      '09:10:00',
      null,
      null,
      ['1.20'],
    ],
  ]);
  for (const sql of ['SELECT 0/0', 'SELECT -1/0', 'SELECT (1/0)::FLOAT'])
    await assert.rejects(runSql(connection, sql, exact), rangeError);
});

test('typed readers use one JSON projection for numeric and text cells and close on errors', async () => {
  // duckdb-typescript emits safe BIGINTs as numbers and every DECIMAL as text by default.
  let reads = 0,
    closed = 0;
  const connection = {
    async runAndReadAll(sql) {
      return {
        columnNames: () => ['id', 'total', 'sku'],
        columnTypes: () => ['BIGINT', 'DECIMAL(23,4)', 'VARCHAR'],
        getRowsJS: () => assert.fail('duplicate projection'),
        getRowsJson() {
          reads++;
          return [[2, sql === 'ordinary' ? '65.0000' : '1234567890123456789.1234', '065.0000']];
        },
        closeSync() {
          closed++;
        },
      };
    },
  };
  assert.deepEqual((await runSql(connection, 'ordinary')).rows, [[2, 65, '065.0000']]);
  await assert.rejects(runSql(connection, 'wide'), rangeError);
  assert.deepEqual((await runSql(connection, 'wide', exact)).rows, [
    ['2', '1234567890123456789.1234', '065.0000'],
  ]);
  assert.equal(reads, 3);
  assert.equal(closed, 3);
});

test('legacy readers keep safe conversion and exact results require lossless input', async () => {
  const reader = {
    columnNames: () => ['id', 'amount'],
    getRowsJS: () => [[12n, 1.25]],
    getRowsJson: () => [['12', '1.250']],
  };
  const connection = { runAndReadAll: async () => reader };
  assert.deepEqual((await runSql(connection, 'legacy')).rows, [[12, 1.25]]);
  await assert.rejects(runSql(connection, 'legacy', exact), rangeError);
  reader.columnTypes = () => ['BIGINT', 'DECIMAL(5,3)'];
  reader.getRowsJson = () => [[12, 1.25]];
  await assert.rejects(runSql(connection, 'lossy'), rangeError);
  await assert.rejects(runSql(connection, 'lossy', exact), rangeError);
  reader.getRowsJson = () => [[9007199254740992, '1.250']];
  await assert.rejects(runSql(connection, 'lossy', exact), rangeError);
});
