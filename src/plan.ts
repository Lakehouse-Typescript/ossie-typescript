import {
  children,
  isAggregate,
  parseExpression,
  references,
  walkExpression,
  type Expr,
} from './expression.js';
import { display, key, lookup, normalize, splitReference, unquote } from './names.js';
import { type Dataset, type Field, type Metric, type SemanticModel, OssieError } from './types.js';
import { RelationshipGraph, type Step } from './graph.js';
import { assertModel } from './validation.js';
import { portable, unsupported } from './sql.js';

export interface WideQuery {
  dimensions?: readonly (string | { field: string; alias: string })[];
  metrics?: readonly (string | { metric: string; alias: string })[];
  filters?: readonly string[];
}
export interface Column {
  expression: string;
  name: string;
  sql_name: string;
}
export interface QueryBranch {
  dataset: string;
  relationships: string[];
  components: number;
}
interface Entry {
  parts: string[];
  alias?: string;
}
interface Resolved {
  dataset?: Dataset;
  member: Field | Metric;
  metric: boolean;
  column: Column;
}
export interface Component {
  node: Expr;
  home: Dataset;
  expr: Expr;
  id: string;
  local: boolean;
}
interface Measure {
  expression: Expr;
  components: Map<Expr, Component>;
}
interface Branch {
  home: Dataset;
  steps: Step[];
  components: Component[];
}
export interface QueryPlan {
  dimensions: Resolved[];
  measures: Measure[];
  columns: Column[];
  filter?: Expr;
  checkFilterType: boolean;
  branches: Branch[];
}
function fail(code: string, message: string): never {
  throw new OssieError(code, message);
}
function invalid(message: string): never {
  return fail('E_INVALID_QUERY', message);
}
function record(v: unknown): v is Record<string, unknown> {
  return (
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(v))
  );
}
function ref(text: unknown): string[] {
  if (typeof text !== 'string') invalid('Expected a reference string');
  try {
    const parts = splitReference(text);
    if (parts.length > 2) invalid('Expected a one- or two-part reference');
    return parts;
  } catch {
    return invalid('Malformed reference ' + text);
  }
}
function entries(query: Record<string, unknown>, part: 'dimensions' | 'metrics'): Entry[] {
  if (!Object.hasOwn(query, part)) return [];
  const array = query[part];
  if (!Array.isArray(array)) invalid(part + ' must be an array');
  const prop = part === 'dimensions' ? 'field' : 'metric';
  return Array.from(array, (item) => {
    if (typeof item === 'string') return { parts: ref(item) };
    if (
      !record(item) ||
      Object.keys(item).length !== 2 ||
      !Object.hasOwn(item, prop) ||
      typeof item.alias !== 'string' ||
      ref(item.alias).length !== 1
    )
      invalid('Expected ' + prop + ' and alias in ' + part);
    return { parts: ref(item[prop]), alias: unquote(ref(item.alias)[0]!) };
  });
}
function read(query: unknown) {
  if (!record(query) || Object.keys(query).some((k) => !['dimensions', 'metrics', 'filters'].includes(k)))
    invalid('Use dimensions, metrics and filters only');
  const dimensions = entries(query, 'dimensions'),
    metrics = entries(query, 'metrics');
  const filters = Object.hasOwn(query, 'filters') ? query.filters : [];
  if (!Array.isArray(filters) || Array.from(filters).some((s) => typeof s !== 'string'))
    invalid('filters must be an array of SQL strings');
  const parsed = Array.from(filters, (s: string) => {
    try {
      return parseExpression(s);
    } catch (e) {
      return invalid('Invalid filter: ' + (e as Error).message);
    }
  });
  if (parsed.length > 1) fail('E_DEFERRED_MULTIPLE_FILTERS', 'Use one filter expression');
  if (!dimensions.length && !metrics.length) fail('E_EMPTY_AGGREGATION_QUERY', 'Select a field or metric');
  return { dimensions, metrics, filter: parsed[0] };
}
function resolve(model: SemanticModel, { parts, alias }: Entry): Resolved {
  const dataset = parts.length === 2 ? lookup(model.datasets, parts[0]!) : undefined;
  const name = parts.at(-1)!;
  const field = lookup(dataset?.fields, name);
  const member = field ?? lookup(parts.length === 1 ? model.metrics : dataset?.metrics, name);
  if (!member) fail('E_NAME_NOT_FOUND', 'Unknown reference ' + parts.join('.'));
  const expression = (dataset ? display(dataset.name) + '.' : '') + display(member.name);
  const column = { expression, name: alias ?? expression, sql_name: alias ?? member.name };
  return { ...(dataset ? { dataset } : {}), member, metric: !field, column };
}

function booleanType(e: Expr, refs: Map<Expr, Resolved>): boolean | undefined {
  switch (e.kind) {
    case 'reference': {
      const t = refs.get(e)?.member.datatype;
      return !t || t === 'Opaque' ? undefined : t === 'Boolean';
    }
    case 'literal':
      return e.value.toUpperCase() === 'NULL' ? undefined : /^(TRUE|FALSE)$/i.test(e.value);
    case 'operator':
      return !['+', '-', '*', '/', '%', '||'].includes(e.op);
    case 'cast':
      return e.target === 'BOOLEAN';
    case 'case':
      return (
        e.branches.map((b) => booleanType(b.then, refs)).find((v) => v !== undefined) ??
        (e.otherwise ? booleanType(e.otherwise, refs) : undefined)
      );
    case 'call': {
      if (['IF', 'IFF'].includes(e.name)) return booleanType(e.args[1]!, refs);
      if (
        [
          'COALESCE',
          'NVL',
          'IFNULL',
          'NULLIF',
          'LAG',
          'LEAD',
          'FIRST_VALUE',
          'LAST_VALUE',
          'MAX',
          'MIN',
        ].includes(e.name)
      )
        return e.args.map((a) => booleanType(a, refs)).find((v) => v !== undefined);
      return ['CONTAINS', 'STARTSWITH', 'ENDSWITH', 'REGEXP_LIKE'].includes(e.name);
    }
  }
}
function checkFilter(filter: Expr | undefined, refs: Map<Expr, Resolved>) {
  if (!filter) return;
  let aggregate = false,
    window = false;
  const datasets = new Set<Dataset>();
  walkExpression(filter, (e) => {
    if (isAggregate(e) || refs.get(e)?.metric) aggregate = true;
    if (e.kind === 'call' && e.over) window = true;
    const d = refs.get(e)?.dataset;
    if (d) datasets.add(d);
  });
  if (aggregate) fail('E_AGGREGATE_IN_WHERE', 'Filters operate on fields before aggregation');
  if (window) fail('E_WINDOW_IN_WHERE', 'Window in filter');
  if (datasets.size > 1)
    fail('E_CROSS_DATASET_FILTER', 'Filter reads ' + [...datasets].map((d) => d.name).join(', '));
  function validatePredicate(e: Expr) {
    if (booleanType(e, refs) === false) invalid('Filter must return a boolean');
    if (e.kind === 'operator' && ['AND', 'OR', 'NOT'].includes(e.op)) e.args.forEach(validatePredicate);
  }
  validatePredicate(filter);
  return [...datasets][0];
}

function splitMetrics(model: SemanticModel, metrics: Resolved[]): Measure[] {
  let next = 0,
    unaggregated = '',
    windowed = '',
    grain = '';
  const measures = metrics.map(({ dataset, member }) => {
    const expression = portable(member.expression);
    const components = new Map<Expr, Component>();
    function add(node: Expr, home: Dataset, expr: Expr, local: boolean) {
      components.set(node, { node, home, expr, id: 'c' + next++, local });
    }
    function visit(node: Expr) {
      if (node.kind === 'reference') {
        unaggregated = member.name;
        return;
      }
      if (node.kind === 'call' && node.over) {
        windowed = member.name;
        return;
      }
      if (!isAggregate(node)) {
        children(node).forEach(visit);
        return;
      }
      if (node.name === 'AGG') {
        const arg = node.args[0]!;
        if (arg.kind !== 'reference') unsupported('Expected a measure');
        const d = lookup(model.datasets, arg.parts[0]!)!;
        add(node, d, portable(lookup(d.metrics, arg.parts[1]!)!.expression), true);
        return;
      }
      const refs = [...node.args, ...node.within.map((s) => s.value)].flatMap(references);
      const homes = new Set(refs.map((r) => lookup(model.datasets, r.parts[0]!)!));
      if (
        homes.size !== 1 ||
        (node.filter && references(node.filter).some((r) => !homes.has(lookup(model.datasets, r.parts[0]!)!)))
      ) {
        grain = member.name;
        return;
      }
      add(node, [...homes][0]!, node, false);
    }
    if (dataset) add(expression, dataset, expression, true);
    else visit(expression);
    return { expression, components };
  });
  if (unaggregated) fail('E_UNAGGREGATED_FINER_GRAIN_REFERENCE', 'Ungrouped field in ' + unaggregated);
  if (windowed) fail('E_DEFERRED_WINDOWED_METRIC', 'Windowed metric ' + windowed);
  if (grain) fail('E_AMBIGUOUS_MEASURE_GRAIN', 'Expected one home dataset per aggregate in ' + grain);
  return measures;
}

export function planQuery(model: SemanticModel, query: WideQuery): QueryPlan {
  assertModel(model);
  const input = read(query);
  const dimensions = input.dimensions.map((d) => resolve(model, d)),
    metrics = input.metrics.map((m) => resolve(model, m));
  const refs = new Map<Expr, Resolved>();
  for (const r of input.filter ? references(input.filter) : []) refs.set(r, resolve(model, r));
  const misplacedMetric = dimensions.find((d) => d.metric),
    misplacedField = metrics.find((m) => !m.metric);
  if (misplacedMetric) fail('E_METRIC_IN_DIMENSIONS', misplacedMetric.column.expression + ' is a metric');
  if (misplacedField) fail('E_FIELD_IN_METRICS', misplacedField.column.expression + ' is a field');
  const filterHome = checkFilter(input.filter, refs);
  const graph = new RelationshipGraph(model);
  const measures = splitMetrics(model, metrics);
  const components = measures.flatMap((m) => [...m.components.values()]);
  const targets = [...new Set(dimensions.map((d) => d.dataset!))];
  const homes = [...new Set(components.map((c) => c.home))];
  const missing = dimensions.map((d) => ({
    d,
    blocked: metrics.filter((_, i) =>
      [...measures[i]!.components.values()].some((c) => !graph.path(c.home, d.dataset!)),
    ),
  }));
  for (const all of [true, false]) {
    const failure = missing.find((m) => m.blocked.length && (m.blocked.length === metrics.length) === all);
    if (failure)
      fail(
        all ? 'E_NO_PATH' : 'E_PARTIAL_DIMENSION_REACHABILITY',
        failure.blocked[0]!.column.expression + ' cannot reach ' + failure.d.column.expression,
      );
  }
  if (!metrics.length) {
    homes.push(...targets.filter((d) => targets.every((target) => graph.path(d, target))));
    if (!homes.length) fail('E_NO_ANCHOR', 'No selected dataset reaches every dimension');
  }
  if (filterHome) {
    for (const home of homes)
      if (!graph.path(home, filterHome)) {
        const metric = metrics.find((_, i) =>
          [...measures[i]!.components.values()].some((c) => c.home === home),
        );
        fail(
          'E_UNSUPPORTED_FILTER_PATH',
          (metric?.column.expression ?? home.name) + ' cannot reach the filter on ' + filterHome.name,
        );
      }
    targets.push(filterHome);
  }
  if (!metrics.length && homes.length > 1) fail('E_AMBIGUOUS_PATH', 'Multiple dimension anchors');
  const branches = homes.map((home) => {
    const steps = new Map<Dataset, Step>();
    for (const target of targets) {
      const path = graph.path(home, target)!;
      if (path.ambiguous) fail('E_AMBIGUOUS_PATH', 'Multiple paths from ' + home.name + ' to ' + target.name);
      for (const step of path.steps) steps.set(step.end, step);
    }
    return { home, steps: [...steps.values()], components: components.filter((c) => c.home === home) };
  });
  if (measures.some((m) => !m.components.size)) unsupported('A metric needs at least one aggregate');
  return {
    dimensions,
    measures,
    columns: [...dimensions, ...metrics].map((r) => r.column),
    branches,
    checkFilterType: !!input.filter && booleanType(input.filter, refs) === undefined,
    ...(input.filter ? { filter: input.filter } : {}),
  };
}
export function assertDistinctColumns(columns: Column[]) {
  const names = new Set<string>();
  for (const col of columns) {
    const id = normalize(col.name);
    if (names.has(id)) fail('E_NAME_COLLISION', 'Repeated JSON column ' + col.name);
    names.add(id);
  }
}
export function datasetFor(model: SemanticModel, name: string) {
  return model.datasets.find((d) => normalize(d.name) === key(name))!;
}
