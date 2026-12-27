# Ossie TypeScript — Business metrics and SQL generation

Define business metrics once, exchange them as YAML or JSON, and run queries against DuckDB. The library reads Apache Ossie semantic models, validates expressions and relationships, and generates SQL that keeps each measure at its original grain. The package includes ES modules and TypeScript declarations.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](FEATURES.md) · [Sales model](examples/sales.ossie.yaml) · [Query](examples/query.json) · [SQL input](examples/data.sql) · [Development](#development) · [License](#license)

## Quick start

From this checkout, install the dependencies and run the sales example.

```sh
npm ci
npm run example
```

[The sales model](examples/sales.ossie.yaml) defines revenue on orders and refunds on a separate dataset. [The query](examples/query.json) asks for net sales and order count by region. [The example](examples/sales.mjs) creates an in-memory database from [sample transactions](examples/data.sql) and prints these rows.

| Region | Orders | Net sales |
| --- | ---: | ---: |
| EAST | 2 | 65 |
| NORTH | 0 | -7 |
| WEST | 1 | 30 |

East has two $40 orders and refunds of $5 and $10. Each order and refund contributes once. North appears because a customer there received a $7 refund.

To see how the totals are built, inspect the plan for the same query.

```sh
node dist/cli.js explain examples/sales.ossie.yaml examples/query.json
```

Look for two entries in `branches`. One aggregates orders and the other aggregates refunds. Both group by customer region before the query combines their totals.

## Use the library

Run `npm pack` in this checkout. Install the resulting tarball from a consuming project with `npm install /path/to/ossie-typescript-0.1.0.tgz`. Model parsing, validation, discovery and SQL generation work in Node.js and bundled browsers. For local execution, also install `@duckdb/node-api`.

```ts
import { compileQuery, parseModel, serializeDocument } from 'ossie-typescript'

const model = parseModel(`
version: 0.3.0.dev0
name: sales
datasets:
  - name: orders
    source: orders
    fields:
      - name: region
        expression: { sql: region }
      - name: amount
        expression: { sql: "quantity * price" }
    metrics:
      - name: revenue
        expression: { sql: SUM(amount) }
`)

const query = { dimensions: ['orders.region'], metrics: ['orders.revenue'] }
const plan = compileQuery(model, query)
console.log(plan.sql)
console.log(serializeDocument(model, 'json'))
```

Continue with the `model` and `query` above. Pass an open DuckDB `connection` containing the orders table to `duckdbExecutor`. The [sales example](examples/sales.mjs) shows how to open and close the connection.

```ts
import { executeQuery } from 'ossie-typescript'
import { duckdbExecutor } from 'ossie-typescript/duckdb'

const { columns, rows } = await executeQuery(model, query, duckdbExecutor(connection))
```

## Use the CLI

`npm run build` produces the local CLI. Installing the tarball also provides the `ossie` command.

```sh
node dist/cli.js validate examples/sales.ossie.yaml
node dist/cli.js inspect examples/sales.ossie.yaml
node dist/cli.js format examples/sales.ossie.yaml --json
node dist/cli.js explain examples/sales.ossie.yaml examples/query.json
node dist/cli.js sql examples/sales.ossie.yaml examples/query.json
node dist/cli.js expand examples/sales.ossie.yaml examples/payments.sql
```

With the DuckDB CLI installed, create a fresh example database and try both query interfaces.

```sh
duckdb shop.duckdb < examples/data.sql
node dist/cli.js query examples/sales.ossie.yaml examples/query.json --database shop.duckdb
node dist/cli.js run examples/sales.ossie.yaml examples/payments.sql --database shop.duckdb
```

Use a single `-` for standard input. Validation accepts several files and `--json` returns structured diagnostics. Query commands open an existing database in read-only mode and restrict data access to that database. Supply trusted SQL to `run` and `expand`. The [query guide](docs/queries.md) explains source permissions and precision.

## Compatibility

This independent implementation targets the [Apache Ossie 0.3.0.dev0 draft](https://github.com/apache/ossie/tree/f04ba81e3ba6ada74d7f19208af8709bedb10252/core-spec) and supports interchange and migration for [OSI 0.1.1](https://github.com/apache/ossie/tree/osi-0.1.1-rc1/core-spec). The [verification guide](docs/verification.md) identifies the upstream revision, the cases exercised, and the boundaries of each check.

## Guides

[Query guide](docs/queries.md) · [Formats and catalog](docs/interchange.md) · [Verification](docs/verification.md)

## Development

```sh
npm test
npm run format:check
npm run test:upstream
npm run test:browser
npm run test:packed
```

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for upstream attribution.
