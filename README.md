# Ossie TypeScript

Define a metric such as net sales in Apache Ossie YAML or JSON and generate DuckDB SQL. Ossie checks how datasets relate, then totals orders and refunds separately so each transaction counts once.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/ossie-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Quick start

Calculate net sales by region with the [sales example](examples/sales.mjs). Start in the repository root.

```sh
npm ci
npm run demo
```

The [sales model](examples/sales.ossie.yaml) keeps orders and refunds in separate datasets. The [query](examples/query.json) groups the [sample transactions](examples/data.sql) by region in an in-memory database.

| Region | Orders | Net sales |
| --- | ---: | ---: |
| EAST | 2 | 65 |
| NORTH | 0 | -7 |
| WEST | 1 | 30 |

East has two $40 orders. Subtracting refunds of $5 and $10 leaves $65 in net sales. North appears because a customer received a $7 refund, even though the region had zero orders.

## Inspect the query plan

Use `explain` to see where those totals come from.

```sh
node dist/cli.js explain examples/sales.ossie.yaml examples/query.json
```

The plan has two entries in `branches`, one for orders and one for refunds. Each groups by customer region before Ossie combines the results.

## Use your own model

[Parse a model and generate SQL](docs/examples.md#use-the-library) in Node.js or a bundled browser. Add `@duckdb/node-api` to execute a query locally. The [CLI](docs/examples.md#use-the-cli) can validate models and explain query plans.

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `ossie`.

Run `node dist/cli.js validate examples/sales.ossie.yaml --json` to check the model before querying it. In the [governed metrics example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/independent-packages.md#check-governed-metrics), the analyst sees one region with a total of 1,200 cents.

[Query guide](docs/queries.md) · [Interchange formats](docs/interchange.md) · [Draft compatibility](docs/examples.md#compatibility) · [Verification](docs/verification.md)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `ossie`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `ossie` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/ossie" --version
```
