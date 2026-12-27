import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decode,
  expressionFor,
  inspectModel,
  isTimeDimension,
  LEGACY_VERSION,
  migrateLegacy,
  parseDocument,
  parseLegacy,
  parseModel,
  parseOntology,
  parseMapping,
  serializeDocument,
  validateDocument,
  validateModel,
  VERSION,
  OntologyIndex,
} from 'ossie-typescript';
import { sales } from './fixture.mjs';

test('JSON and YAML preserve unknown extension data and AI context', () => {
  const model = sales();
  model.ai_context = { instructions: 'Choose net sales', synonyms: ['north'], other: { yes: false } };
  model.nonportable_extensions = [
    {
      vendor_name: 'SHOP',
      data: JSON.parse('{"__proto__":{"ok":true},"null":null,"list":[{},false,3],"date":"2026-01-01"}'),
    },
  ];
  model.datasets[0].fields[0].expression.nonportable_dialects = [{ dialect: 'Acme', expression: '[id]' }];
  for (const format of ['yaml', 'json']) {
    const text = serializeDocument(model, format);
    assert.deepEqual(parseDocument(text), model);
    assert.deepEqual(parseModel(text, { format }), model);
  }
  assert.equal(expressionFor(model.datasets[0].fields[0].expression, 'ACME'), '[id]');
  assert.equal(
    expressionFor({ nonportable_dialects: [{ dialect: 'OSSIE_SQL_2026', expression: 'private' }] }),
    undefined,
  );
  assert.equal({}.ok, undefined);
});
test('rejects duplicate keys, cycles, multiple documents, non-JSON values and malformed encodings', () => {
  for (const input of [
    'a: one\na: two',
    '{"a":1,"a":2}',
    'a: .inf',
    'a: .nan',
    '[&x [*x]]',
    '---\na: b\n---\nc: d',
    'k: !custom data',
    '2: key',
    '{"x":9007199254740993}',
    '{"x":1e400}',
  ])
    assert.throws(() => decode(input), { code: 'E_PARSE' }, input);
  assert.throws(() => decode('bad: json', 'json'), { code: 'E_PARSE' });
  assert.deepEqual(decode('a: &a { x: 1 }\nb: *a'), { a: { x: 1 }, b: { x: 1 } });
  for (const invalid of [BigInt(4), undefined, new Date(), NaN, Infinity, () => 0]) {
    assert.equal(validateModel({ ...sales(), ai_context: { invalid } }).diagnostics[0].code, 'E_JSON');
  }
  const cycle = sales();
  cycle.ai_context = { cycle };
  assert.equal(validateModel(cycle).diagnostics[0].code, 'E_JSON');
});
test('structural validation exposes JSON Pointer paths and every schema checks its own version', () => {
  for (const [change, path] of [
    [{ datasets: [] }, '/datasets'],
    [{ version: '0.4' }, '/version'],
    [{ semantic_model: [] }, '/semantic_model'],
    [{ datasets: [{ name: 'x', source: { kind: 'view', identifier: ['tbl'] } }] }, '/datasets/0/source/kind'],
    [
      { datasets: [{ name: 'x', source: { kind: 'table', identifier: [''] } }] },
      '/datasets/0/source/identifier/0',
    ],
    [{ metrics: [{ name: 'x', expression: {} }] }, '/metrics/0/expression'],
    [
      { metrics: [{ name: 'x', expression: { sql: '1' }, extended_metadata: { hidden: 'yes' } }] },
      '/metrics/0/extended_metadata/hidden',
    ],
    [{ 'x/y~': true }, '/x~1y~0'],
  ]) {
    const result = validateModel({ ...sales(), ...change });
    assert.equal(result.valid, false);
    assert.ok(
      result.diagnostics.some((d) => d.path === path),
      JSON.stringify(result),
    );
  }
  assert.throws(() => parseModel('version: 0.1.1\nsemantic_model: []'), { code: 'E_VALIDATION' });
  assert.equal(validateModel(null).valid, false);
});
test('names, keys, relationships and metric scopes are checked together', () => {
  const m = sales(),
    d = m.datasets[1];
  d.primary_key = ['ID', 'id'];
  d.unique_keys = [
    ['customer', 'amount'],
    ['AMOUNT', 'customer'],
  ];
  d.fields.push(
    { name: 'reVenue', expression: { sql: 'SUM(units)' } },
    { name: 'other', expression: { sql: 'customers.id' } },
  );
  d.metrics.push({ name: 'bad', expression: { sql: 'SUM(orders.amount)' } });
  m.metrics.push(
    { name: 'bad', expression: { sql: 'AGG(orders.amount)' } },
    { name: 'also_bad', expression: { sql: 'SUM(amount)' } },
  );
  m.relationships[0].to_columns = ['region', 'missing'];
  m.relationships[1].from = 'unknown';
  const result = validateModel(m);
  const codes = new Set(result.diagnostics.map((d) => d.code));
  for (const code of [
    'E_DUPLICATE',
    'E_FIELD_AGGREGATE',
    'E_SCOPE',
    'E_MEASURE',
    'E_REFERENCE',
    'E_ARITY',
    'W_REDUNDANT_KEY',
    'W_KEY_COVERAGE',
  ])
    assert.ok(codes.has(code), code);
  assert.equal(validateDocument(m, { schemaOnly: true }).valid, true);
});
test('field metadata, identifiers, shadowed source names and portability', () => {
  const m = sales(),
    d = m.datasets[1];
  d.metrics[0].expression.sql = 'SUM(source.units)';
  d.fields[0].expression = { nonportable_dialects: [{ dialect: 'Custom', expression: 'opaque' }] };
  d.fields[0].extended_metadata = { hidden: true };
  d.fields[0].nonportable_extensions = [{ vendor_name: 'x', data: {} }];
  assert.equal(validateModel(m).valid, true);
  const report = inspectModel(m);
  assert.deepEqual(report.extensionVendors, { x: 1 });
  assert.equal(report.portableMembers, report.totalMembers - 1);
  assert.equal(report.members.find((item) => item.reference === 'orders.id').hidden, true);
  assert.deepEqual(report.members.at(-1).dependencies, ['orders.revenue', 'refunds.refunded']);
  assert.equal(isTimeDimension({ datatype: 'DateTimeTz' }), true);
  assert.equal(isTimeDimension({ datatype: 'Date', dimension: { is_time: false } }), false);
  assert.equal(isTimeDimension({ datatype: 'Integer', dimension: { is_time: true } }), true);
  d.fields.push({ name: 'SOURCE', expression: { sql: 'units' } });
  assert.equal(validateModel(m).valid, false);
  d.fields.pop();
  d.metrics[0].expression.sql = 'SUM("amount")';
  assert.equal(validateModel(m).valid, false);
  d.metrics[0].expression.sql = 'SUM("AMOUNT")';
  assert.equal(validateModel(m).valid, true);
});
test('legacy bundles split explicitly, preserve dialects and isolate the input', () => {
  const model = {
    name: 'sales',
    datasets: [
      {
        name: 'd',
        source: 't',
        fields: [{ name: 'x', expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'x' }] } }],
      },
    ],
    custom_extensions: [{ vendor_name: 'DBT', data: '{"nested":[null]}' }],
  };
  const legacy = parseLegacy(
    JSON.stringify({ version: LEGACY_VERSION, semantic_model: [model, { ...model, name: 'shop' }] }),
  );
  const docs = migrateLegacy(legacy);
  assert.deepEqual(
    docs.map((d) => d.name),
    ['sales', 'shop'],
  );
  assert.deepEqual(docs[0].nonportable_extensions[0].data, { nested: [null] });
  assert.equal(docs[0].datasets[0].fields[0].expression.sql, undefined);
  docs[0].datasets[0].fields[0].expression.nonportable_dialects[0].expression = 'changed';
  assert.equal(migrateLegacy(legacy, { promoteAnsiSql: true })[0].datasets[0].fields[0].expression.sql, 'x');
  legacy.semantic_model[0].datasets[0].primary_key = ['key'];
  assert.throws(() => migrateLegacy(legacy), { code: 'E_VALIDATION' });
  assert.equal(migrateLegacy(legacy, { declareKeyFields: true })[0].datasets[0].fields[1].name, 'key');
  legacy.semantic_model[0].custom_extensions[0].data = 'null';
  assert.throws(() => migrateLegacy(legacy), { code: 'E_EXTENSION' });
  assert.throws(() => migrateLegacy({ version: LEGACY_VERSION, semantic_model: [] }), {
    code: 'E_EMPTY_MODEL',
  });
});
const ontology = {
  version: VERSION,
  name: 'people',
  prefixes: { ex: 'https://example.org/' },
  concepts: [
    { name: 'EmployeeId', type: 'ValueType', extends: ['Integer'] },
    {
      name: 'Person',
      type: 'EntityType',
      identify_by: ['id'],
      iri: 'ex:Person',
      relationships: [
        { name: 'id', roles: [{ concept: 'EmployeeId' }], multiplicity: 'OneToOne', verbalizes: ['has id'] },
      ],
    },
    { name: 'Manager', type: 'EntityType', extends: ['Person'] },
  ],
};
const mapping = {
  version: VERSION,
  name: 'employees',
  ontology_ref: { name: 'people' },
  semantic_model_ref: { name: 'shop' },
  concept_mappings: [
    {
      concept: 'Manager',
      object_mappings: [
        {
          referent_mappings: [
            { relationship: 'Person.id', expression: 'customers.id WHERE customers.id IS NOT NULL' },
          ],
        },
      ],
    },
  ],
};
test('ontology lookup, inheritance, IRIs and cross-document mapping resolution', () => {
  const parsed = parseOntology(serializeDocument(ontology));
  const index = new OntologyIndex(parsed);
  assert.deepEqual(
    index.ancestors('Manager').map((c) => c.name),
    ['Manager', 'Person', 'Any'],
  );
  assert.equal(index.simple('Manager'), true);
  assert.equal(index.relationship('Manager', 'id').name, 'id');
  assert.equal(index.expandIri('ex:Manager'), 'https://example.org/Manager');
  assert.deepEqual(parseMapping(serializeDocument(mapping), { model: sales(), ontology: parsed }), mapping);
  const invalid = structuredClone(mapping);
  invalid.ontology_ref.name = 'elsewhere';
  invalid.concept_mappings[0].object_mappings[0].referent_mappings[0] = {
    relationship: 'missing',
    expression: 'orders.who',
  };
  const result = validateDocument(invalid, { model: sales(), ontology: parsed });
  assert.equal(result.valid, false);
  assert.equal(result.diagnostics.filter((d) => d.code === 'E_REFERENCE').length, 3);
});
test('multiple inheritance keeps the first matching relationship and visits a common parent once', () => {
  const concept = (name, parents, owner) => ({
    name,
    type: 'EntityType',
    extends: parents,
    relationships: owner ? [{ name: 'id', description: owner }] : [],
  });
  const index = new OntologyIndex({
    concepts: [
      concept('Lead', ['Manager', 'Mentor']),
      concept('Manager', ['Person'], 'manager'),
      concept('Mentor', ['Person'], 'mentor'),
      concept('Person', []),
    ],
  });
  assert.deepEqual(
    index.ancestors('Lead').map((c) => c.name),
    ['Lead', 'Manager', 'Person', 'Mentor', 'Any'],
  );
  assert.equal(index.relationship('Lead', 'id').description, 'manager');
  assert.equal(index.relationship('Lead', 'Mentor.id').description, 'mentor');
  assert.equal(index.isSubtype('Lead', 'Any'), true);
  assert.equal(index.isSubtype('Missing', 'Any'), false);
  assert.equal(index.isSubtype('String', 'Any'), false);
});

test('cycles and broken ontology roles are diagnostic, including embedded models', () => {
  const doc = structuredClone(ontology);
  doc.concepts[1].extends = ['Manager'];
  doc.concepts[1].relationships[0].roles = [{ concept: 'Missing' }, { concept: 'Missing' }];
  doc.concepts[1].iri = 'typo:Manager';
  doc.ontology_mappings = [
    {
      semantic_model: { ...sales(), metrics: [{ name: 'bad', expression: { sql: 'missing' } }] },
      concept_mappings: [],
    },
  ];
  const errors = validateDocument(doc).diagnostics;
  for (const code of ['E_CYCLE', 'E_ARITY', 'E_IDENTIFIER', 'E_IRI', 'E_DUPLICATE'])
    assert.ok(
      errors.some((e) => e.code === code),
      code,
    );
  assert.ok(errors.some((e) => e.path.startsWith('/ontology_mappings/0/semantic_model/metrics')));
});
test('YAML merge directives, alias reuse, local overrides, and literal keys preserve their meanings', () => {
  const model = parseModel(`
version: 0.3.0.dev0
name: retail
datasets:
  - &base
    name: orders
    source: purchases
  - <<: *base
    name: recent
ai_context:
  base: &one {currency: EUR, language: de}
  change: &two {currency: USD}
  together: &both {<<: *one, <<: *two}
  reused: *both
  earlier: {<<: [*one, *two]}
  local: {currency: GBP, <<: *one, <<: *two}
  literal: {<<: *one, "<<": original}
`);
  assert.deepEqual(model.datasets[1], { name: 'recent', source: 'purchases' });
  const data = model.ai_context;
  assert.deepEqual(data.together, { currency: 'USD', language: 'de' });
  assert.deepEqual(data.reused, data.together);
  assert.deepEqual(data.earlier, data.base);
  assert.deepEqual(data.local, { currency: 'GBP', language: 'de' });
  assert.deepEqual(data.literal, { ...data.base, '<<': 'original' });
  for (const format of ['yaml', 'json'])
    assert.deepEqual(parseModel(serializeDocument(model, format)), model);
  for (const input of ['<<: 1', 'a: &a {<<: *a}', '<<: [1, 2]', '<<: {n: 0}\nn: 1\nn: 2', '{"<<":1,"<<":2}'])
    assert.throws(() => decode(input), { code: 'E_PARSE' }, input);
});
