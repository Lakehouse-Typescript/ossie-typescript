# Verification

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

The compatibility target is [Apache Ossie revision f04ba81](https://github.com/apache/ossie/tree/f04ba81e3ba6ada74d7f19208af8709bedb10252), including the 0.3.0.dev0 draft. Legacy inputs come from [osi-0.1.1-rc1](https://github.com/apache/ossie/tree/osi-0.1.1-rc1) at commit `faf581054dcf7964d5fe0ceae7d6f415c8ce32a5`. The bundled schemas retain the upstream definitions. See [NOTICE](../NOTICE) for attribution.

## Local checks

Run these commands from the repository root with Node.js 22.15 or later and npm.

```sh
npm ci
npm test
npm run format:check
npm run example
```

The test command builds the library, checks a strict TypeScript consumer, and runs the document, expression, query, CLI, and catalog tests. DuckDB runs in process. The example builds its own in-memory sales database.

## Upstream fixtures

```sh
npm run test:upstream
```

The default runner uses Git to fetch the pinned revision and legacy tag into a temporary directory. It checks the four bundled schemas against upstream JSON, then exercises these inputs.

| Inputs | Count | What the runner compares |
| --- | ---: | --- |
| Portable expressions | 188 | 95 accepted expressions and 93 syntax or validation rejections |
| Draft examples and compliance documents | 37 | Parsed values after both JSON and YAML round trips, plus cross-document checks for mappings |
| Wide-table queries | 67 | SQL columns and result rows, JSON metadata and rows, or the expected diagnostic code |
| Relational queries | 85 | Result headers and ordered rows or the expected rejection reason |
| Legacy TPC-DS example | 1 | OSI bundle round trip and migration with ANSI SQL promotion and explicit key projections |

The query runner executes generated SQL against the [upstream fixture data](https://github.com/apache/ossie/tree/f04ba81e3ba6ada74d7f19208af8709bedb10252/compliance). It respects the fixtures' numeric precision settings and compares unordered wide results as multisets. The counts describe this snapshot. The draft and its examples can evolve independently.

For an offline run, use an Apache Ossie checkout with the legacy tag available locally.

```sh
npm run test:upstream -- /path/to/apache-ossie
```

The runner prints the checkout revision and warns about a different revision. Set `VERBOSE=1` to include the query and generated SQL on failures.

## Browser and package checks

```sh
npm run test:browser
npm run test:packed
npm pack
```

The browser check bundles the public imports with esbuild and runs them in headless Chrome. Set `CHROME_PATH` to the Chrome or Chromium executable on your machine. The default is `/usr/bin/google-chrome`. The check covers parsing, serialization, the Fetch catalog and conditional reads, and SQL generation for both query interfaces.

The package check installs a fresh tarball in a temporary project, compiles and runs a strict TypeScript consumer, and invokes the installed CLI. It then adds the optional DuckDB driver and verifies the sales example. It uses the configured npm registry. The final `npm pack` leaves an installable tarball in the repository.
