# Documents and catalog

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Read and validate](#read-and-validate) · [Write and migrate](#write-and-migrate) · [Ontology and mappings](#ontology-and-mappings) · [REST catalog](#rest-catalog)

## Read and validate

`parseDocument(text)` detects the document family. For a known family, use `parseModel`, `parseLegacy`, `parseOntology`, or `parseMapping`. Pass `{ format: 'json' }` to `parseDocument` for strict JSON input. The format layer checks duplicate keys, finite numbers, safe integers, string keys, alias expansion and nesting. Serialization preserves values and model order. A new serialization uses fresh formatting and omits comments.

The YAML loader resolves anchors, aliases, and merge keys. Local keys take priority. For repeated `<<` directives the last directive wins, and for a list of merged maps the first map wins. Quote `"<<"` to use it as a literal key. Serialization writes the resolved values.

`validateDocument(value)` returns `{ valid, diagnostics }`. Each finding carries a code, severity, message, and a JSON Pointer path. Expression syntax findings also include a zero-based character offset in the expression. The empty pointer identifies the document root. Use `{ schemaOnly: true }` to isolate JSON Schema checks. The bundled schemas are available through `ossie-typescript/schemas/ossie-schema.json`, `osi-schema.json`, `ontology.json`, and `mapping.json` under the same prefix.

```ts
import { decode, validateModel } from 'ossie-typescript'

const result = validateModel(decode('version: 0.3.0.dev0\nname: sales'))
for (const finding of result.diagnostics) {
  console.log(finding.path, finding.code, finding.message)
}
```

Use `assertModel(value)` to narrow an unknown object in TypeScript. Parsing and assertion failures throw `OssieError`. Validation exceptions expose all findings in `diagnostics`. A warning keeps a document valid. Examples include redundant keys and members with only vendor expressions.

## Write and migrate

`serializeDocument(document, 'yaml')` and `serializeDocument(document, 'json')` write either version in its own document shape. OSI 0.1.1 carries a list of models, per-expression dialects and text-encoded vendor data. Ossie 0.3.0.dev0 carries one model, portable SQL, optional dialect variants and structured vendor data.

```ts
import { parseLegacy, migrateLegacy, serializeDocument } from 'ossie-typescript'

const bundle = parseLegacy(legacyText)
const models = migrateLegacy(bundle)
const files = models.map(model => serializeDocument(model, 'yaml'))
```

Migration preserves each dialect entry in `nonportable_dialects` and parses each extension's JSON object into `nonportable_extensions`. The optional flags describe what the caller knows about the source.

| Library option | CLI flag | Use when |
| --- | --- | --- |
| `promoteAnsiSql` | `--promote-ansi` | The legacy ANSI expressions are intended as portable SQL. Each promoted expression passes the draft validator. |
| `declareKeyFields` | `--declare-keys` | A key or relationship refers directly to a physical column with the same name. The migrator adds a field projection for each such column. |

```sh
ossie migrate legacy.yaml --out-dir migrated --promote-ansi --declare-keys
```

The output directory receives one numbered file per model. Exclusive file creation protects existing files. A single model can also be written to standard output. The original bundle retains its root-level vendor and dialect declarations.

## Ontology and mappings

An ontology describes concepts, roles, identifying relationships and inheritance. Use `new OntologyIndex(ontology)` to find `ancestors(name)`, resolve a `relationship(concept, name)`, inspect `identifiers(concept)`, and `expandIri(iri)`. Ancestors begin with the selected concept and follow declared parents in order. Every entity includes the built-in Any concept.

Pass both referenced documents to enable cross-checks on a standalone mapping. The caller chooses the documents, so references remain local and predictable.

```ts
import { parseMapping, parseOntology, parseModel } from 'ossie-typescript'

const ontology = parseOntology(ontologyText)
const model = parseModel(modelText)
const mapping = parseMapping(mappingText, { ontology, model })
```

The validator checks document names, target concepts, inherited roles, identifier arity, child links and qualified fields. Mapping expressions support a scalar expression and an optional WHERE predicate. Ontology `requires` and `derived_by` rules are preserved as text. A warning reports the count for a caller that runs an external rule evaluator. The CLI accepts the same inputs via `ossie validate mapping.yaml --ontology ontology.yaml --model model.yaml`.

## REST catalog

The [beta REST contract](https://github.com/apache/ossie/blob/f04ba81e3ba6ada74d7f19208af8709bedb10252/rest/openapi.yaml) defines discovery, validation and model operations. This example uses a local Fetch handler.

```ts
import { OssieClient, createCatalog } from 'ossie-typescript/rest'

const catalog = new OssieClient('https://catalog.example', { fetch: createCatalog() })
const config = await catalog.getConfig()
const check = await catalog.validateModel(model)
if (check.valid) {
  const saved = await catalog.createModel(model)
  const cached = await catalog.getModel(model.name, saved.etag)
  const updated = await catalog.replaceModel(
    { ...model, description: 'Quarterly sales' },
    saved.entityVersion,
  )
  console.log(cached === null, updated.entityVersion)
}
for await (const summary of catalog.models({ pageSize: 25 })) {
  console.log(summary.name, summary.entity_version)
}
```

With the default Fetch implementation, set the catalog's HTTP base URL. Supply a bearer token through `token` as a string or async provider. A client can also receive an AbortSignal. `listModels` returns a single page. `models` advances page tokens automatically.

A catalog name uses ASCII letters, digits, underscores and hyphens. A conditional GET or HEAD returns `null` on HTTP 304. Send the last entity version to `replaceModel` and `deleteModel`. HTTP 409 indicates a conflict and 428 indicates a required version. `CatalogError` exposes the HTTP status and details from the response.

A handler stores models in memory. Create one instance for the lifetime of the catalog. By default it allows local access, uses the root path, and caps each body at 4 MiB. For a network service, provide an `authorize(request)` callback returning `true`, `401`, or `403`, and configure persistence and transport at the host. Set `basePath` and `maxBodyBytes` to match the host.
