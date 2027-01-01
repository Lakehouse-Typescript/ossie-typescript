# Feature guide

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line)

| Area | Public entry points | Behavior |
| --- | --- | --- |
| Documents | `parseDocument`, `parseModel`, `serializeDocument` | YAML 1.2 and JSON, single draft models, legacy bundles, ontology and mapping documents |
| Validation | `validateDocument`, `validateModel`, `assertModel` | Local JSON Schemas plus namespace, reference, key, relationship and expression checks |
| Migration | `parseLegacy`, `migrateLegacy` | One draft document per legacy model, structured extension data, optional ANSI SQL promotion and key projection |
| Discovery | `inspectModel`, `isTimeDimension`, `expressionFor` | Display metadata, hidden flags, time roles, direct dependencies, dialects and vendor counts |
| Expressions | `parseExpression`, `walkExpression`, `references`, `compileExpression` | Typed syntax trees, filters, ordered aggregates, windows, built-in function checks and DuckDB SQL |
| Model graph | `RelationshipGraph` | Directed paths, composite keys, reversed one-to-many links, ambiguity detection |
| Wide queries | `compileQuery`, `executeQuery` | Dimension-only, metric-only and grouped results, one filter, independent aggregation, SQL or JSON names |
| Relational queries | `compileRelational`, `compileRelation` | Explicit joins, grouped `AGG`, named `METRIC` projections, reusable measure sources, subqueries and CTEs |
| Execution | `ossie-typescript/duckdb` | DuckDB result conversion, column order, safe numbers, exact ID and decimal strings, and driver cleanup |
| Ontologies | `parseOntology`, `OntologyIndex`, `parseMapping` | Inheritance, relationship lookup, identifier schemes, QName expansion and nested mapping checks |
| Catalog | `ossie-typescript/rest` | Eight beta REST operations, Fetch client, in-memory handler, pagination, ETags, optimistic concurrency and access callback |

## Scope

The packaged compilers emit DuckDB SQL. The relational compiler handles the SELECT forms described in the [query guide](docs/queries.md). The wide interface implements the draft's single-filter query object. The format libraries preserve vendor expressions and ontology rules for the systems that interpret them. The catalog keeps data for the lifetime of a handler instance.

See [verification](docs/verification.md) for the compatibility tests and [interchange](docs/interchange.md) for the format and REST APIs.
