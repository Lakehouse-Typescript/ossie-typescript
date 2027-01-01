# Querying a semantic model

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

Use a **wide query** when the model defines the paths between metrics and dimensions. Choose a **relational query** when the caller supplies the joins, grouping, and ordering. Both interfaces compile to DuckDB SQL and work with the same [sales model](../examples/sales.ossie.yaml) and [sample data](../examples/data.sql).

## Wide queries

Run the following code from the checkout after `npm run build`. The plan contains SQL, an ordered column description, and one branch per contributing dataset.

```ts
import { readFileSync } from 'node:fs'
import { compileQuery, executeQuery, parseModel } from 'ossie-typescript'
import { duckdbExecutor } from 'ossie-typescript/duckdb'

const model = parseModel(readFileSync('examples/sales.ossie.yaml', 'utf8'))
const query = {
  dimensions: [{ field: 'customers.region', alias: 'region' }],
  metrics: [{ metric: 'orders.order_count', alias: 'orders' }, 'net'],
  filters: ["customers.region IN ('EAST', 'NORTH')"],
}
const plan = compileQuery(model, query, { binding: 'json' })
console.log(plan.branches)
```

Given a DuckDB connection populated from the sample data, run the plan through the adapter.

```ts
const result = await executeQuery(model, query, duckdbExecutor(connection))
console.log(result.rows)
```

The two rows are `{ region: 'EAST', orders: 2, net: 65 }` and `{ region: 'NORTH', orders: 0, net: -7 }` in either order. [The runnable example](../examples/sales.mjs) shows how to open and close a connection and sort the full result.

### Choosing fields and metrics

- Use a qualified field such as `customers.region` in `dimensions`. A dimensions-only query returns distinct tuples. Exactly one selected dataset must reach all the others.
- A dataset metric such as `orders.revenue` aggregates rows from its own source. A model metric such as `net` combines aggregates, potentially across datasets. A metrics-only query returns one row, including for empty input.
- Use one boolean expression in `filters`. Combine predicates on a single dataset with `AND` or `OR`. The filter applies before aggregation, and every contributing dataset needs a path to that dataset.
- Simple names use case-insensitive matching. Double quotes delimit exact identifiers. For example, write `'"Order Lines"."Unit Price"'` to select a field whose name includes spaces.
- A column has its canonical `expression`, JSON `name`, and DuckDB `sql_name`. The default JSON key for a dataset member includes its dataset. The default SQL column uses just the member name. An alias sets both. Use unique JSON keys with `executeQuery` or `binding: 'json'`.

The planner follows many-to-one relationships toward the one side, follows one-to-many relationships in reverse, and follows one-to-one relationships either way. It projects composite keys in the declared order. Each branch counts a source row once per selected tuple. The final merge matches null keys and includes groups contributed by any branch. For a missing branch, it evaluates the aggregate on empty input, preserving the difference between `COUNT(*)`, `SUM(amount)`, and `COALESCE(SUM(amount), 0)`.

## Relational queries

`compileRelational(model, select)` expands a trusted SELECT into SQL with ordinary result columns. Query a dataset as `shop.orders` or `orders`. Use `AGG` to evaluate its measure in a SELECT list, HAVING predicate or ORDER BY expression. Use a field in a row filter or join condition. For model-level metrics such as `net`, use the wide interface.

```ts
import { compileRelational } from 'ossie-typescript'
import { runSql } from 'ossie-typescript/duckdb'

const select = readFileSync('examples/payments.sql', 'utf8')
const payments = await runSql(connection, compileRelational(model, select))
console.log(payments.rows)
```

[The full join](../examples/payments.sql) groups by the order-side customer. Customer 1 has two orders and two refunds, which make four joined rows. The source identities give the correct totals of 80 and 15. The refund for customer 3 appears under a null order-side customer.

| Customer | Revenue | Refunded |
| ---: | ---: | ---: |
| 1 | 80 | 15 |
| 2 | 30 | null |
| null | null | 7 |

### Define a measure in a query

A CTE or derived table can carry measures to an outer SELECT. Use `METRIC(expression) AS name` as a complete item in an ungrouped projection. The outer query supplies the grouping.

```sql
WITH priced AS (
  SELECT customer, METRIC(AGG(revenue) / COUNT(DISTINCT id)) AS per_order
  FROM shop.orders
)
SELECT customer, AGG(per_order) AS average_order
FROM priced
GROUP BY customer
ORDER BY customer
```

Customer 1 averages 40 and customer 2 averages 30. An ordinary `SUM` inside `METRIC` reads the rows of the defining projection. Each `AGG` keeps the identities of its upstream rows, even through later joins.

### Reuse measures across models

`compileRelation` retains the SQL and the metadata a downstream dataset needs to evaluate a measure. Bind the result under the exact **receiving dataset name**. The binding supplies the source for that dataset.

```ts
import { compileRelation } from 'ossie-typescript'

const paid = compileRelation(model, 'SELECT customer, revenue AS gross FROM shop.orders')
const downstream = parseModel(`
version: 0.3.0.dev0
name: billing
datasets:
  - name: paid_orders
    source: paid
    fields:
      - name: customer
        expression: { sql: customer }
    metrics:
      - name: sales
        expression: { sql: AGG(source.gross) }
`)
const options = { measureSources: new Map([['paid_orders', paid]]) }
const totals = await executeQuery(
  downstream,
  { metrics: ['paid_orders.sales'] },
  duckdbExecutor(connection),
  options,
)
console.log(totals.rows)
```

The result is `[{ 'paid_orders.sales': 110 }]`. The same options work with `compileRelational`.

## Execution and diagnostics

The library accepts ordinary table names and structured table identifiers. Enable `allowQuerySources: true` or the CLI flag `--allow-query-sources` for a trusted SELECT or WITH source. Use trusted inputs for relational SQL, compiled bindings and `runSql`. The host controls database permissions and resource limits. The CLI opens an existing database read-only and disables external access.

The relational compiler covers the SELECT forms above, explicit joins, subqueries, CTEs, and set operations on evaluated fields. DuckDB binds physical names and types. Relational measure evaluation can retain a list of source identities and values per group. Wide queries use separate grouped branches and are a good starting point for large groups.

`parseExpression` supports window specifications and `compileExpression` emits window SQL. Wide model metrics currently use ordinary grouped aggregates. Date conversion accepts ISO strings and literal formats using the draft's portable tokens, such as `TO_DATE('31/12/2026', 'DD/MM/YYYY')`. Format names follow DuckDB's locale. Vendor expressions remain available for dialect-specific callers.

### Numeric results

`executeQuery` takes an async function from SQL to rows in column order. `duckdbExecutor` implements this interface. For direct SQL, `runSql` returns column names and rows as arrays.

The default `numericMode: 'safe'` returns JSON numbers. Integers must fit the JavaScript safe range and decimal values must survive a round trip through JSON numbers. For exact account IDs and currency totals, pass `numericMode: 'exact'` to either entry point.

```ts
const exact = { numericMode: 'exact' } as const
const sales = await executeQuery(model, query, duckdbExecutor(connection, exact))
// The EAST row is { region: 'EAST', orders: '2', net: '65.00' }.

const receipt = await runSql(connection,
  'SELECT 9007199254740993::BIGINT AS id, 1234567890123456789.1234::DECIMAL(23,4) AS total',
  exact,
)
console.log(receipt.rows) // [['9007199254740993', '1234567890123456789.1234']]
```

Exact mode returns top-level `DECIMAL`, `BIGINT`, `HUGEINT`, their unsigned integer counterparts and `BIGNUM` columns as strings. This keeps the declared decimal scale and one representation per column, including small counts. Smaller integers and finite floating-point values stay numeric. SQL nulls stay `null`. Nested values follow the driver's JSON representation.

Both `@duckdb/node-api` and `duckdb-typescript` supply the required `columnTypes()` metadata and decimal text by default. With `duckdb-typescript`, keep `decimals: 'string'` so the adapter can check precision.

### Query errors

| Error code | How to proceed |
| --- | --- |
| `E_INVALID_QUERY` | Check the query shape, aliases, and boolean result of the filter. |
| `E_NAME_NOT_FOUND`, `E_NAME_COLLISION` | Check member names with `inspectModel` and assign unique output aliases. |
| `E_NO_PATH`, `E_PARTIAL_DIMENSION_REACHABILITY` | Choose a dimension reachable from every contributing dataset. |
| `E_NO_ANCHOR`, `E_AMBIGUOUS_PATH` | Supply one starting dataset and one path to each target, or use an explicit relational join. |
| `E_MEASURE` | Use `AGG` in a grouped expression and project bare measures only through intermediate relations. |
| `E_UNSUPPORTED_QUERY` | Inspect the error message for the required source binding, expression, or SQL form. |
| `E_RESULT_RANGE` | Use `numericMode: 'exact'` for wide integers and decimals. Choose finite values for floating-point results. |
