import { Ajv2020 } from 'ajv/dist/2020.js';
import core from '../schemas/ossie-schema.json' with { type: 'json' };
import legacy from '../schemas/osi-schema.json' with { type: 'json' };
import ontology from '../schemas/ontology.json' with { type: 'json' };
import mapping from '../schemas/mapping.json' with { type: 'json' };
import {
  type Dataset,
  type Diagnostic,
  type DocumentKind,
  type SemanticModel,
  type MappingDocument,
  type Ontology,
  type ValidationResult,
  type Expression,
  type OssieDocument,
  OssieError,
  LEGACY_VERSION,
} from './types.js';
import { ExpressionError, key, lookup, normalize, tokenize } from './names.js';
import { isAggregate, parseExpression, walkExpression, type Expr } from './expression.js';
import { checkMapping, checkOntology } from './ontology.js';

let schemas: Ajv2020 | undefined;
function schema(kind: DocumentKind) {
  if (!schemas) {
    const ajv = new Ajv2020({ strict: false, allErrors: true, ownProperties: true, validateFormats: false });
    const base = 'https://raw.githubusercontent.com/apache/ossie/main/';
    ajv.addSchema(core, base + 'core-spec/ossie-schema.json');
    ajv.addSchema(ontology, base + 'ontology/ontology.json');
    ajv.addSchema(legacy);
    ajv.addSchema(mapping);
    schemas = ajv;
  }
  return schemas.getSchema({ model: core, legacy, ontology, mapping }[kind].$id)!;
}
export interface ValidationOptions {
  kind?: DocumentKind;
  /** Supplying both documents enables field and relationship resolution for a standalone mapping. */
  ontology?: Ontology;
  model?: SemanticModel;
  schemaOnly?: boolean;
}
export type Report = (code: string, path: string, message: string, offset?: number) => void;
export function documentKind(data: unknown): DocumentKind {
  if (data && typeof data === 'object') {
    if ('version' in data && data.version === LEGACY_VERSION) return 'legacy';
    if ('concepts' in data) return 'ontology';
    if ('ontology_ref' in data || 'semantic_model_ref' in data || 'concept_mappings' in data)
      return 'mapping';
  }
  return 'model';
}
function pointer(s: string) {
  return s.replaceAll('~', '~0').replaceAll('/', '~1');
}

function checkJson(data: unknown, report: Report) {
  const seen = new Set<object>();
  let nodes = 0;
  function check(value: unknown, path: string, depth: number): boolean {
    if (++nodes > 1000000 || depth > 128) {
      report('E_LIMIT', path, 'Document exceeds size or nesting limit');
      return false;
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
    )
      return true;
    if (
      typeof value !== 'object' ||
      (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    ) {
      report('E_JSON', path, 'Expected a JSON value with finite numbers and safe integers');
      return false;
    }
    if (seen.has(value)) {
      report('E_JSON', path, 'Circular reference');
      return false;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) if (!check(value[i], path + '/' + i, depth + 1)) return false;
    } else {
      for (const [k, v] of Object.entries(value))
        if (!check(v, path + '/' + pointer(k), depth + 1)) return false;
    }
    seen.delete(value);
    return true;
  }
  return check(data, '', 0);
}

export function validateDocument(data: unknown, options: ValidationOptions = {}): ValidationResult {
  const diagnostics: Diagnostic[] = [];
  const report: Report = (code, path, message, offset) =>
    diagnostics.push({
      code,
      path,
      message,
      severity: code.startsWith('W_') ? 'warning' : 'error',
      ...(offset === undefined ? {} : { offset }),
    });
  const kind = options.kind ?? documentKind(data);
  if (!checkJson(data, report)) return { valid: false, diagnostics };
  const validate = schema(kind);
  if (!validate(data)) {
    for (const error of validate.errors ?? []) {
      const prop = error.params.missingProperty ?? error.params.additionalProperty;
      const path = error.instancePath + (typeof prop === 'string' ? '/' + pointer(prop) : '');
      const values = error.params.allowedValues ?? error.params.allowedValue;
      report(
        'E_SCHEMA',
        path,
        (error.message ?? 'Invalid document') + (values !== undefined ? ' ' + JSON.stringify(values) : ''),
      );
    }
  } else if (!options.schemaOnly) {
    if (kind === 'model') checkModel(data as SemanticModel, report);
    if (kind === 'ontology') {
      const doc = data as Ontology;
      checkOntology(doc, report);
      doc.ontology_mappings?.forEach((item, i) => {
        const root = '/ontology_mappings/' + i;
        checkModel(item.semantic_model, (code, path, msg, offset) =>
          report(code, root + '/semantic_model' + path, msg, offset),
        );
        checkMapping(item.concept_mappings, doc, item.semantic_model, (code, path, msg) =>
          report(code, root + path, msg),
        );
      });
    }
    if (kind === 'mapping') {
      const doc = data as MappingDocument;
      if (options.ontology && options.ontology.name !== doc.ontology_ref.name)
        report('E_REFERENCE', '/ontology_ref/name', 'Expected ontology ' + doc.ontology_ref.name);
      if (options.model && options.model.name !== doc.semantic_model_ref.name)
        report(
          'E_REFERENCE',
          '/semantic_model_ref/name',
          'Expected semantic model ' + doc.semantic_model_ref.name,
        );
      if (!options.ontology || !options.model)
        report('W_UNRESOLVED', '', 'Supply the referenced ontology and model for complete cross-checks');
      checkMapping(doc.concept_mappings, options.ontology, options.model, report);
    }
  }
  return { valid: !diagnostics.some((d) => d.severity === 'error'), diagnostics };
}
export function validateModel(data: unknown): ValidationResult {
  return validateDocument(data, { kind: 'model' });
}
export function assertDocument(
  data: unknown,
  options: ValidationOptions = {},
): asserts data is OssieDocument {
  const result = validateDocument(data, options);
  if (!result.valid)
    throw new OssieError(
      'E_VALIDATION',
      result.diagnostics
        .filter((d) => d.severity === 'error')
        .map((d) => (d.path || '/') + ' ' + d.message)
        .join('\n'),
      result.diagnostics,
    );
}
export function assertModel(data: unknown): asserts data is SemanticModel {
  assertDocument(data, { kind: 'model' });
}

function checkModel(model: SemanticModel, report: Report) {
  function unique(items: { name: string }[] | undefined, path: string, names = new Set<string>()) {
    items?.forEach(({ name }, i) => {
      if (!name.trim() || [...name].length > 128 || name.includes('\0'))
        report('E_IDENTIFIER', path + '/' + i + '/name', 'Use an identifier of 1 to 128 characters');
      const k = normalize(name);
      if (names.has(k)) report('E_DUPLICATE', path + '/' + i + '/name', 'Duplicate name ' + name);
      names.add(k);
    });
    return names;
  }
  unique(model.datasets, '/datasets');
  unique(model.metrics, '/metrics');
  unique(model.relationships, '/relationships');
  model.datasets.forEach((d, i) => {
    const p = '/datasets/' + i;
    unique(d.metrics, p + '/metrics', unique(d.fields, p + '/fields'));
    if (typeof d.source === 'string') {
      if (!d.source.trim()) report('E_SOURCE', p + '/source', 'Expected a table or query');
      else if (/^\s*(select|with)\b/i.test(d.source)) {
        try {
          const tokens = tokenize(d.source);
          if (
            tokens.some((t, j) => t.text === ';' && j !== tokens.length - 1) ||
            !tokens.some((t) => t.upper === 'SELECT') ||
            tokens.length < 2
          )
            report('E_SOURCE', p + '/source', 'Expected one query');
        } catch {
          report('W_SOURCE', p + '/source', 'Source query uses engine-specific syntax');
        }
      }
    }
    const keySets = new Set<string>();
    function validateKey(cols: string[], path: string) {
      const seen = new Set<string>();
      cols.forEach((col, j) => {
        if (!d.fields?.some((f) => normalize(f.name) === normalize(col)))
          report('E_REFERENCE', path + '/' + j, 'Unknown field ' + d.name + '.' + col);
        if (seen.has(normalize(col))) report('E_DUPLICATE', path + '/' + j, 'Repeated key field ' + col);
        seen.add(normalize(col));
      });
      const id = JSON.stringify([...seen].sort());
      if (keySets.has(id)) report('W_REDUNDANT_KEY', path, 'Redundant unique key on ' + d.name);
      keySets.add(id);
    }
    if (d.primary_key) validateKey(d.primary_key, p + '/primary_key');
    d.unique_keys?.forEach((cols, j) => validateKey(cols, p + '/unique_keys/' + j));
    d.fields?.forEach((f, j) =>
      checkExpression(f.expression, p + '/fields/' + j + '/expression', model, report, d, true),
    );
    d.metrics?.forEach((m, j) =>
      checkExpression(m.expression, p + '/metrics/' + j + '/expression', model, report, d),
    );
  });
  model.metrics?.forEach((m, i) =>
    checkExpression(m.expression, '/metrics/' + i + '/expression', model, report),
  );
  model.relationships?.forEach((r, i) => {
    const p = '/relationships/' + i;
    if (r.from_columns.length !== r.to_columns.length)
      report('E_ARITY', p, 'Relationship ' + r.name + ' requires matching column counts');
    for (const side of ['from', 'to'] as const) {
      const d = model.datasets.find((d) => normalize(d.name) === normalize(r[side]));
      if (!d) {
        report('E_REFERENCE', p + '/' + side, 'Unknown dataset ' + r[side]);
        continue;
      }
      const columns = r[(side + '_columns') as 'from_columns' | 'to_columns'];
      const path = p + '/' + side + '_columns';
      columns.forEach((col, j) => {
        if (!d.fields?.some((f) => normalize(f.name) === normalize(col)))
          report('E_REFERENCE', path + '/' + j, 'Unknown field ' + d.name + '.' + col);
      });
      const one =
        r.cardinality === 'OneToOne' || (r.cardinality === 'OneToMany' ? side === 'from' : side === 'to');
      const keys = [...(d.primary_key ? [d.primary_key] : []), ...(d.unique_keys ?? [])];
      const names = new Set(columns.map(normalize));
      if (one && keys.length && !keys.some((cols) => cols.every((c) => names.has(normalize(c)))))
        report('W_KEY_COVERAGE', path, 'Join fields cover no declared key of ' + d.name);
    }
  });
}

function checkExpression(
  expression: Expression,
  path: string,
  model: SemanticModel,
  report: Report,
  dataset?: Dataset,
  field = false,
) {
  if (!expression.sql) {
    report('W_NONPORTABLE', path, 'Only vendor dialects are available');
    return;
  }
  path += '/sql';
  let root: Expr;
  try {
    root = parseExpression(expression.sql);
  } catch (e) {
    if (!(e instanceof ExpressionError)) throw e;
    report('E_EXPRESSION', path, e.message, e.offset);
    return;
  }
  const sourceAllowed = !dataset?.fields?.some((f) => normalize(f.name) === 'SOURCE');
  walkExpression(root, (node) => {
    if (node.kind === 'call' && node.name === 'AGG') {
      const arg = node.args[0]!;
      if (arg.kind !== 'reference') return false;
      const [owner, name] = arg.parts as [string, string];
      if (
        field ||
        (dataset
          ? key(owner) !== 'SOURCE' || !sourceAllowed
          : !lookup(lookup(model.datasets, owner)?.metrics, name))
      )
        report('E_MEASURE', path, 'Invalid measure reference ' + arg.parts.join('.'));
      return false;
    }
    if (field && isAggregate(node))
      report('E_FIELD_AGGREGATE', path, 'Field expressions must preserve source rows');
    if (node.kind !== 'reference') return;
    const parts = node.parts;
    const first = parts[0]!;
    const source = parts.length === 2 && key(first) === 'SOURCE';
    const valid = field
      ? parts.length === 1 || source
      : dataset
        ? parts.length === 1
          ? !!lookup(dataset.fields, first)
          : source && sourceAllowed
        : parts.length === 2 && !!lookup(lookup(model.datasets, first)?.fields, parts[1]!);
    if (!valid)
      report(
        'E_SCOPE',
        path,
        'Reference outside ' +
          (field ? 'the source' : (dataset?.name ?? 'the model')) +
          ' scope: ' +
          parts.join('.'),
      );
  });
}
