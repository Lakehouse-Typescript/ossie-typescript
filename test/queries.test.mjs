import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  VERSION,
  compileExpression,
  compileQuery,
  compileRelation,
  compileRelational,
  executeQuery,
  parseExpression,
  references,
  validateModel,
} from 'ossie-typescript';
import { duckdbExecutor, runSql } from 'ossie-typescript/duckdb';
import { byRegion, example, expected, query, sales, seed } from './fixture.mjs';
let fixture;
before(async () => {
  fixture = await seed();
});
after(() => fixture.close());
const run = (sql) => runSql(fixture.connection, sql);
const wide = (model, q, options = {}) => executeQuery(model, q, duckdbExecutor(fixture.connection), options);
const relational = (sql, model = sales()) => run(compileRelational(model, sql));
test('expression tree identifies references without reading quoted literals, comments or date parts', () => {
  const expr = parseExpression(
    `CASE WHEN region LIKE 'x.y' THEN DATEDIFF(day, t."Start Time", t.finish) ELSE -1 END /* ignored */`,
  );
  assert.deepEqual(
    references(expr).map((r) => r.parts),
    [['region'], ['t', '"Start Time"'], ['t', 'finish']],
  );
  const window = parseExpression(
    'SUM(x) FILTER (WHERE live) OVER (PARTITION BY store ORDER BY sale DESC ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)',
  );
  assert.equal(window.over.order[0].nulls, 'FIRST');
  assert.equal(window.over.frame.start.offset.value, '2');
  assert.deepEqual(
    references(window).map((r) => r.parts[0]),
    ['x', 'live', 'store', 'sale'],
  );
  assert.equal(parseExpression('x + y * z').args[1].op, '*');
  assert.equal(parseExpression('custom(a)', { syntaxOnly: true }).name, 'CUSTOM');
});
test('invalid syntax and unsupported function forms fail with offsets', () => {
  for (const sql of [
    '',
    'x +',
    'x; SELECT 1',
    'SUM()',
    'COUNT(DISTINCT *)',
    'RANK()',
    'AVG(*)',
    'ROW_NUMBER(1) OVER ()',
    'AGG(x)',
    'AGG(d.m) FILTER (WHERE true)',
    'IF(x,1)',
    'SELECT x FROM t',
    'a = b = c',
    'unknown(x)',
    'x IN ()',
    'COUNT(*) FILTER (WHERE SUM(x)>2)',
    'x NOT LIKE',
    'CAST(x AS arbitrary)',
    'x::INT',
    'x /*',
    'a'.repeat(129),
    '('.repeat(130) + 'x' + ')'.repeat(130),
  ]) {
    assert.throws(
      () => parseExpression(sql),
      (e) => e instanceof SyntaxError && e.offset >= 0,
      sql,
    );
  }
});
test('DuckDB translation covers ISO weekdays, boundary differences, positions, nulls and numeric operators', async () => {
  const cases = [
    ["EXTRACT(DAYOFWEEK FROM DATE '2026-12-27')", 7],
    ["DATEDIFF(week, DATE '2026-12-27', DATE '2026-12-28')", 1],
    ["DATEADD(day, 1, DATE '2026-01-31')", '2026-02-01 00:00:00'],
    ["POSITION('b' IN 'abc')", 2],
    ["CHARINDEX('bc','abc')", 2],
    ['GREATEST(NULL,3)', null],
    ['LEAST(3,NULL,5)', null],
    ['NVL2(NULL,1,2)', 2],
    ['ZEROIFNULL(NULL)', 0],
    ['NULLIFZERO(0)', null],
    ['-5 / 2', -2.5],
    ["TRY_CAST('oops' AS INT)", null],
    ["'O''Neil' ILIKE 'o%'", true],
    ['2 BETWEEN 1 AND 3 AND NULL IS DISTINCT FROM 0', true],
    ['1 NOT IN (2,3)', true],
    ["REGEXP_COUNT('hello', 'l')", 2],
    ['COUNT(*) FILTER (WHERE FALSE)', 0],
  ];
  for (const [sql, expected] of cases)
    assert.equal((await run('SELECT ' + compileExpression(sql))).rows[0][0], expected, sql);
});
test('cross-fact queries keep equal-valued rows and groups missing from either side', async () => {
  const m = sales();
  const result = await wide(m, query);
  assert.deepEqual(result.rows.sort(byRegion), expected);
  assert.deepEqual(
    compileQuery(m, query).branches.map((b) => b.relationships),
    [['order_customer'], ['refund_customer']],
  );
  assert.deepEqual((await wide(m, { metrics: ['net', 'orders.revenue', 'refunds.refunded'] })).rows, [
    { net: 88, 'orders.revenue': 110, 'refunds.refunded': 22 },
  ]);
  assert.deepEqual(
    (await wide(m, { dimensions: ['customers.region'], filters: ["customers.region = 'EAST'"] })).rows,
    [{ 'customers.region': 'EAST' }],
  );
  assert.deepEqual(
    (await wide(m, { metrics: ['orders.order_count', 'orders.revenue'], filters: ['false'] })).rows,
    [{ 'orders.order_count': 0, 'orders.revenue': null }],
  );
  assert.deepEqual((await wide(m, { ...query, filters: ['false'] })).rows, []);
});
test('multi-branch missing-input values come from each entire local expression', async () => {
  const model = sales();
  model.datasets[1].metrics.push({
    name: 'adjusted',
    expression: { sql: 'COALESCE(SUM(amount) FILTER (WHERE source.units > 1), -5) + COUNT(*)' },
  });
  const { rows } = await wide(model, {
    dimensions: query.dimensions,
    metrics: ['orders.adjusted', 'refunds.refunded'],
  });
  assert.deepEqual(
    rows.sort(byRegion).map((r) => r['orders.adjusted']),
    [42, -5, 31],
  );
});
test('ambiguous paths, unreachable dimensions and query shape errors have stable precedence', async () => {
  const m = sales();
  const bad = [
    [null, 'E_INVALID_QUERY'],
    [{ limit: 1 }, 'E_INVALID_QUERY'],
    [{ metrics: [{ metric: 'net' }] }, 'E_INVALID_QUERY'],
    [{ metrics: [{ metric: 'net', alias: 'a b' }] }, 'E_INVALID_QUERY'],
    [{ dimensions: null }, 'E_INVALID_QUERY'],
    [{ metrics: ['net'], filters: ['1 + 2'] }, 'E_INVALID_QUERY'],
    [{ metrics: ['net'], filters: ['false', 'x.y'] }, 'E_DEFERRED_MULTIPLE_FILTERS'],
    [{}, 'E_EMPTY_AGGREGATION_QUERY'],
    [{ metrics: ['x'] }, 'E_NAME_NOT_FOUND'],
    [{ dimensions: ['net'] }, 'E_METRIC_IN_DIMENSIONS'],
    [{ metrics: ['orders.id'] }, 'E_FIELD_IN_METRICS'],
    [{ dimensions: ['net'], metrics: ['x'] }, 'E_NAME_NOT_FOUND'],
    [{ ...query, filters: ['SUM(orders.amount)>0'] }, 'E_AGGREGATE_IN_WHERE'],
    [{ ...query, filters: ['ROW_NUMBER() OVER () = 2'] }, 'E_WINDOW_IN_WHERE'],
    [{ ...query, filters: ['orders.amount = refunds.amount'] }, 'E_CROSS_DATASET_FILTER'],
    [{ dimensions: ['orders.id'], metrics: ['refunds.refunded'] }, 'E_NO_PATH'],
    [
      { dimensions: ['orders.id'], metrics: ['orders.revenue', 'refunds.refunded'] },
      'E_PARTIAL_DIMENSION_REACHABILITY',
    ],
    [{ dimensions: ['orders.id', 'refunds.amount'] }, 'E_NO_ANCHOR'],
    [{ ...query, filters: ['orders.id > 0'] }, 'E_UNSUPPORTED_FILTER_PATH'],
  ];
  for (const [q, code] of bad) assert.throws(() => compileQuery(m, q), { code }, JSON.stringify(q));
  m.relationships.push({ ...m.relationships[0], name: 'second_customer' });
  assert.throws(() => compileQuery(m, query), { code: 'E_AMBIGUOUS_PATH' });
  assert.throws(() => compileQuery(m, { ...query, filters: ['orders.id > 0'] }), {
    code: 'E_UNSUPPORTED_FILTER_PATH',
  });
  m.relationships.pop();
  m.relationships[0].cardinality = 'OneToOne';
  assert.throws(() => compileQuery(m, { dimensions: ['customers.id', 'orders.id'] }), {
    code: 'E_AMBIGUOUS_PATH',
  });
});
test('SQL columns can repeat while JSON keys are unique', async () => {
  const q = { metrics: ['orders.revenue', 'ORDERS.REVENUE'] };
  const result = await run(compileQuery(sales(), q).sql);
  assert.deepEqual(result, { columns: ['revenue', 'revenue'], rows: [[110, 110]] });
  await assert.rejects(wide(sales(), q), { code: 'E_NAME_COLLISION' });
  await assert.rejects(
    executeQuery(sales(), query, async () => [[2]]),
    { code: 'E_RESULT' },
  );
});
test('declared one-side matches may duplicate a row in different groups only', async () => {
  const m = sales();
  m.datasets[0].source = "SELECT * FROM customers UNION ALL SELECT 1, 'east' UNION ALL SELECT 1, 'other'";
  assert.throws(() => compileQuery(m, query), { code: 'E_UNSUPPORTED_QUERY' });
  const result = await wide(m, query, { allowQuerySources: true });
  assert.deepEqual(result.rows.sort(byRegion), [
    expected[0],
    expected[1],
    { region: 'OTHER', orders: 2, net: 65 },
    expected[2],
  ]);
});
test('composite reversed relationships use the projected values at both ends', async () => {
  const m = sales();
  m.datasets[1].fields.push({ name: 'constant', expression: { sql: '5 + 1' } });
  m.datasets[0].fields.push({ name: 'other', expression: { sql: '3 * 2' } });
  m.relationships[0] = {
    name: 'inverse',
    cardinality: 'OneToMany',
    from: 'customers',
    to: 'orders',
    from_columns: ['other', 'id'],
    to_columns: ['constant', 'customer'],
  };
  assert.deepEqual((await wide(m, query)).rows.sort(byRegion), expected);
});
test('quoted multipart physical names and vendor-only expressions remain isolated', async () => {
  await fixture.connection.run('CREATE TABLE "d.with.dots" AS SELECT 42 AS "Order Total"');
  const m = {
    version: VERSION,
    name: 'x',
    datasets: [
      {
        name: 'Order Lines',
        source: { kind: 'table', identifier: ['d.with.dots'] },
        fields: [
          { name: 'Gross Sales', expression: { sql: '"Order Total"' } },
          { name: 'private', expression: { nonportable_dialects: [{ dialect: 'd', expression: 'x' }] } },
        ],
        metrics: [{ name: 'total', expression: { sql: 'SUM("Gross Sales")' } }],
      },
    ],
  };
  assert.deepEqual((await wide(m, { metrics: ['"Order Lines".total'] })).rows, [
    { '"Order Lines".total': 42 },
  ]);
  assert.throws(() => compileQuery(m, { dimensions: ['"Order Lines".private'] }), {
    code: 'E_UNSUPPORTED_QUERY',
  });
});
test('rejects model measures with undefined grain, windows and ungrouped fields', () => {
  for (const [sql, code] of [
    ['SUM(orders.amount) - orders.id', 'E_UNAGGREGATED_FINER_GRAIN_REFERENCE'],
    ['SUM(SUM(orders.amount)) OVER ()', 'E_DEFERRED_WINDOWED_METRIC'],
    ['COUNT(*)', 'E_AMBIGUOUS_MEASURE_GRAIN'],
    ['SUM(orders.amount - refunds.amount)', 'E_AMBIGUOUS_MEASURE_GRAIN'],
    ['SUM(orders.amount) FILTER (WHERE refunds.amount > 0)', 'E_AMBIGUOUS_MEASURE_GRAIN'],
  ]) {
    const m = sales();
    m.metrics[0].expression.sql = sql;
    assert.throws(() => compileQuery(m, query), { code }, sql);
  }
});
test('a source measure is validated structurally and requires an executable binding', () => {
  const m = sales();
  m.datasets[1].metrics[0].expression.sql = 'AGG(source.payments)';
  assert.equal(validateModel(m).valid, true);
  assert.throws(() => compileQuery(m, query), { code: 'E_UNSUPPORTED_QUERY' });
});
test('relational AGG counts equal rows once per source identity and skips outer padding', async () => {
  const result = await relational(example('payments.sql'));
  assert.deepEqual(result.rows, [
    [1, 80, 15],
    [2, 30, null],
    [null, null, 7],
  ]);
  const cte = await relational(
    'WITH a AS (SELECT revenue AS pay, customer FROM shop.orders) SELECT customer, AGG(pay) AS total FROM a GROUP BY customer HAVING AGG(pay)>35 ORDER BY customer',
  );
  assert.deepEqual(cte.rows, [[1, 80]]);
});
test('relational measure expressions support distinct, filters, ratios and scalar source columns', async () => {
  const m = sales();
  m.datasets[1].metrics.push({
    name: 'ratio',
    expression: { sql: 'SUM(DISTINCT amount) FILTER (WHERE source.units > 0) / NULLIF(COUNT(*), 0)' },
  });
  const result = await relational(
    'SELECT customer, AGG(ratio) AS r FROM orders GROUP BY customer ORDER BY customer',
    m,
  );
  assert.deepEqual(result.rows, [
    [1, 20],
    [2, 30],
  ]);
  assert.deepEqual(
    (await relational('SELECT AGG(order_count) AS n, AGG(revenue) AS total FROM orders WHERE 1 = 0')).rows,
    [[0, null]],
  );
});
test('scalar measure use and multiple statements are rejected', () => {
  for (const sql of [
    'SELECT AGG(amount) FROM orders',
    'SELECT revenue FROM orders',
    'SELECT * FROM orders',
    'SELECT amount FROM orders WHERE revenue > 0',
    'SELECT AGG(revenue) FILTER (WHERE amount > 0) FROM orders',
    'SELECT id FROM orders; SELECT id FROM orders',
    'SELECT AGG(revenue) FROM shop',
    'SELECT AGG(revenue) FROM orders a JOIN orders b ON a.id=b.id',
  ]) {
    assert.throws(
      () => compileRelational(sales(), sql),
      (e) => ['E_MEASURE', 'E_UNSUPPORTED_QUERY'].includes(e.code),
      sql,
    );
  }
});
test('driver reports values outside the JSON number range', async () => {
  await assert.rejects(run('SELECT 999999999999999999::BIGINT'), { code: 'E_RESULT_RANGE' });
  await assert.rejects(run('SELECT 1 / 0'), { code: 'E_RESULT_RANGE' });
});
const billed = `
  SELECT o.customer AS customer, o.id AS id, o.revenue AS gross, r.refunded AS refunds,
    METRIC(AGG(o.revenue) - AGG(r.refunded)) AS net,
    METRIC(SUM(o.amount)) AS joined
  FROM shop.orders o JOIN shop.refunds r ON o.customer=r.customer`;
test('METRIC binds ordinary aggregates to the defining join and derived measures to their own sources', async () => {
  const result = await relational(
    'WITH billed AS (' + billed + ') SELECT AGG(net) AS net, AGG(joined) AS joined FROM billed',
  );
  assert.deepEqual(result.rows, [[65, 160]]);
  const multi = await relational(
    'WITH billed AS (' +
      billed +
      '), per_order AS (SELECT METRIC(AGG(net) / COUNT(DISTINCT id)) AS avg_net FROM billed) SELECT AGG(avg_net) AS n FROM per_order',
  );
  assert.deepEqual(multi.rows, [[32.5]]);
  for (const sql of [
    'SELECT METRIC(amount) AS v FROM orders',
    'SELECT METRIC(SUM(revenue)) AS v FROM orders',
    'SELECT METRIC(SUM(amount)) AS v FROM orders GROUP BY customer',
    'SELECT METRIC(AGG(amount)) AS v FROM orders',
    'SELECT METRIC(COUNT(*)) + 1 AS v FROM orders',
    'SELECT GREATEST(revenue, 1) FROM orders',
  ])
    assert.throws(() => compileRelation(sales(), sql), { code: 'E_MEASURE' }, sql);
});
test('a compiled source relation retains upstream row identities through both query interfaces', async () => {
  const m = {
    version: VERSION,
    name: 'resale',
    datasets: [
      {
        name: 'paid',
        source: 'billed',
        fields: [{ name: 'cust', expression: { sql: 'customer' } }],
        metrics: [
          { name: 'sales', expression: { sql: 'AGG(source.gross)' } },
          { name: 'per_order', expression: { sql: 'AGG(source.net) / COUNT(DISTINCT source.id)' } },
        ],
      },
    ],
  };
  const options = { measureSources: new Map([['paid', compileRelation(sales(), billed)]]) };
  const q = { dimensions: ['paid.cust'], metrics: ['paid.sales', 'paid.per_order'] };
  assert.deepEqual((await wide(m, q, options)).rows, [
    { 'paid.cust': 1, 'paid.sales': 80, 'paid.per_order': 32.5 },
  ]);
  assert.deepEqual(
    (
      await run(
        compileRelational(m, 'SELECT AGG(sales) AS gross, AGG(per_order) AS per_order FROM paid', options),
      )
    ).rows,
    [[80, 32.5]],
  );
  m.datasets[0].fields[0].expression.sql = 'gross';
  assert.throws(() => compileQuery(m, q, options), { code: 'E_MEASURE' });
  m.datasets[0].fields[0].expression.sql = 'customer';
  m.datasets[0].metrics[1].expression.sql = 'SUM(source.gross)';
  assert.throws(() => compileQuery(m, q, options), { code: 'E_MEASURE' });
});
test('filters check expression result types even with physical fields of undeclared type', async () => {
  const model = sales();
  const q = { metrics: ['orders.order_count'] };
  for (const filter of [
    'orders.id',
    'CASE WHEN orders.amount > 5 THEN 1 ELSE 0 END',
    'NOT orders.amount',
    'TRUE AND 1',
    'IF(TRUE, 2, 3)',
    'CAST(0 AS INTEGER)',
    'COALESCE(NULL, 42)',
  ]) {
    await assert.rejects(wide(model, { ...q, filters: [filter] }), { code: 'E_INVALID_QUERY' }, filter);
  }
  model.datasets[1].fields.push({ name: 'eligible', expression: { sql: 'units > 1' } });
  assert.deepEqual((await wide(model, { ...q, filters: ['orders.eligible'] })).rows, [
    { 'orders.order_count': 2 },
  ]);
});
test('decimal values must survive serialization to a JavaScript number', async () => {
  await assert.rejects(run('SELECT 1000000000000000.01::DECIMAL(18,2)'), { code: 'E_RESULT_RANGE' });
  await assert.rejects(run('SELECT 1.0000000000000000001::DECIMAL(25,19)'), { code: 'E_RESULT_RANGE' });
  assert.deepEqual(
    (await run('SELECT 0.00000001::DECIMAL(18,8), -100.00::DECIMAL(18,2), 0::DECIMAL(8,2)')).rows,
    [[1e-8, -100, 0]],
  );
});
test('percentiles, ranks, CASE, and moving windows execute with portable defaults', async () => {
  const model = sales(),
    d = model.datasets[1];
  d.metrics.push(
    { name: 'p50', expression: { sql: 'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY amount)' } },
    { name: 'p20', expression: { sql: 'PERCENTILE_DISC(0.2) WITHIN GROUP (ORDER BY amount DESC)' } },
    { name: 'p90', expression: { sql: 'APPROX_PERCENTILE(amount,0.9)' } },
  );
  const result = await relational(
    'SELECT AGG(p50) AS p50, AGG(p20) AS p20, AGG(p90) AS p90 FROM shop.orders',
    model,
  );
  assert.deepEqual(result.rows, [[40, 40, 40]]);
  const running = compileExpression(
    'SUM(CASE WHEN x IS NULL THEN 0 ELSE x END) OVER (ORDER BY x DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)',
  );
  assert.deepEqual(
    (
      await run(
        'SELECT ' + running + ' AS total FROM (VALUES (2),(1),(NULL)) t(x) ORDER BY x DESC NULLS FIRST',
      )
    ).rows,
    [[0], [2], [3]],
  );
  const ranked = await relational(
    'SELECT customer, RANK() OVER (ORDER BY customer DESC) AS pos FROM orders ORDER BY customer DESC',
  );
  assert.deepEqual(ranked.rows, [
    [2, 1],
    [1, 2],
    [1, 2],
  ]);
  assert.throws(() => parseExpression('SUM(AVG(x))'), SyntaxError);
});
test('nested scalar SELECT, UNION ALL, NATURAL and USING joins have separate measure scopes', async () => {
  const both = await relational(
    `SELECT customer FROM (SELECT customer FROM orders WHERE id=10) a NATURAL JOIN (SELECT 1 AS k) b UNION ALL SELECT (SELECT COUNT(*) FROM refunds) AS customer FROM customers WHERE id=3`,
  );
  assert.deepEqual(both.rows, [[1], [3]]);
  for (const join of ['NATURAL JOIN (SELECT 1 AS revenue) b', 'JOIN (SELECT 1 AS revenue) b USING(revenue)'])
    assert.throws(() => compileRelational(sales(), 'SELECT a.customer FROM orders a ' + join), {
      code: 'E_MEASURE',
    });
  assert.deepEqual((await relational('SELECT GREATEST(AGG(revenue),0) AS total FROM shop.orders')).rows, [
    [110],
  ]);
});
test('date conversion accepts ISO strings and the portable date format tokens', async () => {
  const cases = [
    ["TO_DATE('2024-02-29')", '2024-02-29'],
    ["TO_TIMESTAMP('2026-12-27 10:30:00')", '2026-12-27 10:30:00'],
    ["TO_DATE('27/12/2026','DD/MM/YYYY')", '2026-12-27'],
    ["TO_TIMESTAMP('10:23:45 PM 12/27/26', 'HH12:MI:SS AM MM/DD/YY')", '2026-12-27 22:23:45'],
    [
      "TO_CHAR(TIMESTAMP_NTZ '2026-12-27 22:23:45', 'DAY DY DD MONTH MON MM YYYY YY HH24 HH12 HH MI SS AM %')",
      'Sunday Sun 27 December Dec 12 2026 26 22 10 10 23 45 PM %',
    ],
  ];
  for (const [sql, expected] of cases) {
    assert.equal((await run('SELECT ' + compileExpression(sql))).rows[0][0], expected, sql);
    assert.equal(
      (await relational('SELECT ' + sql + ' AS dt FROM orders LIMIT 1')).rows[0][0],
      expected,
      sql,
    );
  }
  for (const sql of ["TO_DATE('2026','ZZZZ')", 'TO_CHAR(d, fmt)']) {
    assert.throws(() => compileExpression(sql), { code: 'E_UNSUPPORTED_QUERY' });
  }
});
test('AGG uses the grouping context of its own SELECT', async () => {
  for (const sql of [
    'SELECT customer FROM orders WHERE AGG(revenue)>1',
    'SELECT * FROM customers JOIN orders ON AGG(revenue)>1',
    'SELECT customer FROM orders GROUP BY AGG(revenue)',
    'SELECT SUM(AGG(revenue)) FROM orders',
    'SELECT SUM(amount) FILTER (WHERE AGG(revenue)>5) FROM orders',
    'SELECT customer FROM orders WHERE GREATEST(AGG(revenue),0)>1',
    'SELECT METRIC(SUM(amount)) AS total, COUNT(*) AS n FROM orders',
    'SELECT revenue, COALESCE(AGG(order_count),0) AS n FROM orders',
    'SELECT revenue, GREATEST(AGG(order_count),0) AS n FROM orders',
  ])
    assert.throws(() => compileRelation(sales(), sql), { code: 'E_MEASURE' }, sql);
  const sql =
    'SELECT customer, AGG(revenue) AS gross FROM orders WHERE (SELECT AGG(refunded) FROM refunds) > 0 GROUP BY customer HAVING AGG(revenue)>0 ORDER BY AGG(revenue) DESC';
  assert.deepEqual((await relational(sql)).rows, [
    [1, 80],
    [2, 30],
  ]);
});
test('projected aliases keep measure identity and resolve at every ORDER BY position', async () => {
  const result = await relational(
    'SELECT customer, AGG(revenue) AS revenue FROM orders GROUP BY customer ORDER BY customer, revenue',
  );
  assert.deepEqual(result.rows, [
    [1, 80],
    [2, 30],
  ]);
  for (const sql of [
    'SELECT revenue AS v, customer AS v FROM orders',
    'SELECT customer AS v, revenue AS v FROM orders',
    'SELECT revenue AS v, AGG(revenue) AS v FROM orders',
    'SELECT revenue AS v FROM orders ORDER BY v',
    'SELECT AGG(revenue) AS revenue FROM orders ORDER BY orders.revenue',
  ])
    assert.throws(() => compileRelation(sales(), sql), { code: 'E_MEASURE' }, sql);
});
