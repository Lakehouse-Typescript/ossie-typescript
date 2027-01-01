# Ossie models, queries and CLI

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Use the library](#use-the-library) · [Use the CLI](#use-the-cli) · [Compatibility](#compatibility)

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

Continue with the `model` and `query` above. Pass an open DuckDB `connection` containing the orders table to `duckdbExecutor`. The [sales example](../examples/sales.mjs) shows how to open and close the connection.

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

Use a single `-` for standard input. Validation accepts several files and `--json` returns structured diagnostics. Query commands open an existing database in read-only mode and restrict data access to that database. Supply trusted SQL to `run` and `expand`. The [query guide](queries.md) explains source permissions and precision.

## Compatibility

This independent implementation targets the [Apache Ossie 0.3.0.dev0 draft](https://github.com/apache/ossie/tree/f04ba81e3ba6ada74d7f19208af8709bedb10252/core-spec) and supports interchange and migration for [OSI 0.1.1](https://github.com/apache/ossie/tree/osi-0.1.1-rc1/core-spec). The [verification guide](verification.md) identifies the upstream revision, the cases exercised, and the boundaries of each check.

## Development

```sh
npm test
npm run format:check
npm run test:upstream
npm run test:browser
npm run test:packed
```
