# Ossie TypeScript — Semantic models and DuckDB SQL generation

Define business metrics in Apache Ossie YAML or JSON and turn them into SQL. The library validates relationships and aggregates each measure at its original grain before combining results.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/ossie-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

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

## Use your own model

[Parse a model and generate SQL](docs/examples.md#use-the-library) in Node.js or a bundled browser. Add `@duckdb/node-api` to execute a query locally. The [CLI](docs/examples.md#use-the-cli) can validate models and explain query plans.

[Query guide](docs/queries.md) · [Interchange formats](docs/interchange.md) · [Draft compatibility](docs/examples.md#compatibility) · [Verification](docs/verification.md)
