import { type Expr, type Call, type Reference, isAggregate, walkExpression } from './expression.js';
import { key, lookup, normalize, quote, unquote } from './names.js';
import { emit, portable, sourceSql, unsupported, type SqlOptions } from './sql.js';
import { OssieError, type Dataset } from './types.js';

export function measureError(message: string): never {
  throw new OssieError('E_MEASURE', message);
}
/**
 * A measure travels through an ordinary SQL projection as a struct. A unique
 * source ordinal distinguishes equal-valued rows. Null padding produces a null
 * struct, so the grouping operation can remove padding independently of data.
 */
export interface Measure {
  pack: string;
  aggregate: (column: string) => string;
}
export type Relation = Map<string, Measure | null>;
export interface CompiledRelation {
  sql: string;
  columns: ReadonlyMap<string, Measure | null>;
}
export function sourceFor(dataset: Dataset, options: SqlOptions) {
  const binding = options.measureSources?.get(dataset.name);
  const sql = binding ? '(' + binding.sql + ')' : sourceSql(dataset.source, options);
  function column(part: string, asMeasure = false) {
    const m = binding?.columns.get(key(part));
    if (asMeasure && !m) unsupported('Expected a measure source for ' + dataset.name + '.' + part);
    if (!asMeasure && m) measureError('Use AGG to read source measure ' + part);
    return 'src.' + quote(unquote(part));
  }
  function measure(part: string) {
    const value = column(part, true);
    return { value, measure: binding!.columns.get(key(part))! };
  }
  return { sql, column, measure };
}
export function relationFor(dataset: Dataset, options: SqlOptions): { sql: string; columns: Relation } {
  const columns: Relation = new Map();
  const select: string[] = [];
  const source = sourceFor(dataset, options);
  const sourceColumn = (n: Expr) => (n.kind === 'reference' ? source.column(n.parts.at(-1)!) : undefined);
  const fields = new Map<string, string>();
  for (const f of dataset.fields ?? []) {
    const value = emit(portable(f.expression), sourceColumn);
    fields.set(f.name, value);
    select.push(value + ' AS ' + quote(f.name));
    columns.set(normalize(f.name), null);
  }
  function local(n: Expr) {
    if (n.kind !== 'reference') return;
    if (n.parts.length === 2) return sourceColumn(n);
    return '(' + fields.get(lookup(dataset.fields, n.parts[0]!)!.name) + ')';
  }
  for (const metric of dataset.metrics ?? []) {
    const measure = makeMeasure(portable(metric.expression), metric.name, local, (ref) =>
      source.measure(ref.parts[1]!),
    );
    columns.set(normalize(metric.name), measure);
    select.push(measure.pack + ' AS ' + quote(metric.name));
  }
  if (!select.length) unsupported('Dataset ' + dataset.name + ' has no exposed columns');
  return {
    sql: '(SELECT ' + select.join(', ') + ' FROM ' + source.sql + ' AS src)',
    columns,
  };
}
export function makeMeasure(
  expression: Expr,
  name: string,
  local: (n: Expr) => string | undefined,
  resolve: (n: Reference) => { value: string; measure: Measure },
): Measure {
  const values = ['rid := row_number() OVER ()'];
  const aggregates = new Map<Expr, (column: string) => string>();
  walkExpression(expression, (e) => {
    if (e.kind === 'call' && e.over) unsupported('Windowed measure ' + name);
    if (e.kind === 'reference') measureError('Ungrouped reference in ' + name);
    if (!isAggregate(e)) return;
    const index = 'v' + values.length;
    if (e.name === 'AGG') {
      const ref = e.args[0]!;
      if (ref.kind !== 'reference') measureError('Expected a measure reference');
      // Nested structs carry their original ordinals through the derived measure.
      const derived = resolve(ref);
      values.push(index + ' := ' + derived.value);
      aggregates.set(e, (column) =>
        derived.measure.aggregate('struct_extract(' + column + ", '" + index + "')"),
      );
      return false;
    }
    const value = e.star ? '1' : emit(e.within[0]?.value ?? e.args[0]!, local);
    values.push(
      index + ' := ' + (e.filter ? 'CASE WHEN ' + emit(e.filter, local) + ' THEN ' + value + ' END' : value),
    );
    aggregates.set(e, (column) => aggregate(e, column, index));
    return false;
  });
  if (!aggregates.size) measureError('Expected an aggregate in ' + name);
  return {
    pack: 'struct_pack(' + values.join(', ') + ')',
    aggregate: (column) => emit(expression, (node) => aggregates.get(node)?.(column)),
  };
}
function aggregate(call: Call, column: string, index: string) {
  // Distinct structs retain separate source rows even when their values match.
  const rows = 'list(DISTINCT ' + column + ') FILTER (WHERE ' + column + ' IS NOT NULL)';
  const values = 'list_transform(' + rows + ", lambda item: struct_extract(item, '" + index + "'))";
  const input = call.distinct ? 'list_distinct(' + values + ')' : values;
  let name = call.name.toLowerCase(),
    extra = '';
  if (call.within.length) {
    name = call.name === 'PERCENTILE_CONT' ? 'quantile_cont' : 'quantile_disc';
    extra = ', ' + (call.within[0]!.direction === 'DESC' ? '-' : '') + emit(call.args[0]!);
  } else if (call.name === 'APPROX_PERCENTILE') {
    name = 'approx_quantile';
    extra = ', ' + emit(call.args[1]!);
  }
  const result = 'list_aggregate(' + input + ", '" + name + "'" + extra + ')';
  return ['COUNT', 'APPROX_COUNT_DISTINCT'].includes(call.name) ? 'coalesce(' + result + ', 0)' : result;
}
