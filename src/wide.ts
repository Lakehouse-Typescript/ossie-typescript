import { type Expr, walkExpression, isAggregate } from './expression.js';
import { lookup, normalize, quote } from './names.js';
import {
  assertDistinctColumns,
  datasetFor,
  planQuery,
  type Column,
  type Component,
  type QueryBranch,
  type WideQuery,
} from './plan.js';
import { sourceFor } from './measures.js';
import { emit, portable, unsupported, type SqlOptions } from './sql.js';
import type { Dataset, Field, Json, SemanticModel } from './types.js';
import { OssieError } from './types.js';

export interface CompiledQuery {
  sql: string;
  columns: Column[];
  branches: QueryBranch[];
}
export interface QueryResult {
  columns: Column[];
  rows: Record<string, Json>[];
}
export interface CompileOptions extends SqlOptions {
  binding?: 'sql' | 'json';
}
export type Executor = (sql: string) => Promise<readonly (readonly Json[])[]>;

/** Lower each grain separately, then stitch groups using null-safe equality. */
export function compileQuery(
  model: SemanticModel,
  query: WideQuery,
  options: CompileOptions = {},
): CompiledQuery {
  const plan = planQuery(model, query);
  const { dimensions, branches, measures, columns, filter } = plan;
  const keys = dimensions.map((_, i) => 'd' + i);
  const select = (parts: string[]) => parts.join(', ');
  const ctes: string[] = [];
  const values = new Map<Expr, string>();
  // Keep generated CTEs distinct from physical names, including unqualified tables.
  const sourceText =
    model.datasets.map((d) => JSON.stringify(d.source).toLowerCase()).join(' ') +
    ' ' +
    [...(options.measureSources?.values() ?? [])].map((s) => s.sql.toLowerCase()).join(' ');
  let prefix = 'ossie_src_';
  while (sourceText.includes(prefix)) prefix = '_' + prefix;
  const aliases = new Map(model.datasets.map((d, i) => [d, prefix + i]));
  const used = new Map<Dataset, Set<Field>>();
  const raw = new Map<Dataset, Map<string, string>>();
  const sources = new Map<Dataset, ReturnType<typeof sourceFor>>();
  function use(d: Dataset) {
    if (!used.has(d)) {
      used.set(d, new Set());
      raw.set(d, new Map());
      sources.set(d, sourceFor(d, options));
    }
    return aliases.get(d)!;
  }
  function field(d: Dataset, f: Field) {
    use(d);
    used.get(d)!.add(f);
    return 'f' + d.fields!.indexOf(f);
  }
  function byName(d: Dataset, name: string) {
    return field(
      d,
      d.fields!.find((f) => normalize(f.name) === normalize(name))!,
    );
  }
  function column(d: Dataset, f: Field) {
    return use(d) + '.' + field(d, f);
  }
  const group = dimensions.map((d, i) => column(d.dataset!, d.member) + ' AS ' + keys[i]);
  const predicate = filter
    ? emit(filter, (n) => {
        if (n.kind !== 'reference') return;
        const d = datasetFor(model, n.parts[0]!);
        return column(d, lookup(d.fields, n.parts[1]!)!);
      })
    : '';
  const where = !filter
    ? ''
    : plan.checkFilterType
      ? ` WHERE CASE WHEN typeof(${predicate}) IN ('BOOLEAN', '"NULL"') THEN CAST((${predicate}) AS BOOLEAN) ELSE error('Ossie requires a boolean filter') END`
      : ' WHERE ' + predicate;
  function component(c: Component) {
    const { home, local, expr } = c;
    let aggregate = false;
    walkExpression(expr, (node) => {
      if (isAggregate(node)) aggregate = true;
      if (node.kind === 'call' && node.over)
        unsupported('Dataset measure needs a grouped expression over ordinary source rows');
    });
    if (!aggregate) unsupported('Expected an aggregate over ' + home.name);
    const source = sources.get(home)!;
    function rawColumn(sql: string) {
      const sources = raw.get(home)!;
      if (!sources.has(sql)) sources.set(sql, 's' + sources.size);
      return 'h.' + sources.get(sql);
    }
    return emit(expr, (n: Expr) => {
      if (n.kind === 'call' && n.name === 'AGG') {
        const ref = n.args[0]!;
        if (ref.kind !== 'reference') unsupported('Expected a measure');
        const derived = source.measure(ref.parts[1]!);
        return derived.measure.aggregate(rawColumn(derived.value));
      }
      if (n.kind !== 'reference') return;
      if (local && n.parts.length === 2) return rawColumn(source.column(n.parts[1]!));
      return 'h.' + field(home, lookup(home.fields, n.parts.at(-1)!)!);
    });
  }

  branches.forEach(({ home, steps, components }, i) => {
    const alias = use(home),
      branch = 'b' + i;
    const joins = steps
      .map(({ start, end, left, right }) => {
        const a = use(start),
          b = use(end);
        const on = left
          .map((col, j) => a + '.' + byName(start, col) + ' = ' + b + '.' + byName(end, right[j]!))
          .join(' AND ');
        return ' LEFT JOIN ' + b + ' ON ' + on;
      })
      .join('');
    const from = ' FROM ' + alias + joins + where;
    if (!components.length) {
      ctes.push(branch + ' AS (SELECT DISTINCT ' + select(group) + from + ')');
      return;
    }
    // Distinct by physical row identity and tuple, never by the numeric measure value.
    const rows = 'SELECT ' + (steps.length ? 'DISTINCT ' : '') + select([alias + '.*', ...group]) + from;
    const aggregates = components.map((c) => {
      const sql = component(c);
      const present = branch + '.' + c.id;
      const empty = '(SELECT ' + sql + ' FROM ' + alias + ' AS h WHERE FALSE)';
      values.set(
        c.node,
        keys.length && branches.length > 1
          ? '(CASE WHEN ' + branch + '.present IS NULL THEN ' + empty + ' ELSE ' + present + ' END)'
          : present,
      );
      return sql + ' AS ' + c.id;
    });
    ctes.push(
      branch +
        ' AS (SELECT ' +
        select([...keys, '1 AS present', ...aggregates]) +
        ' FROM (' +
        rows +
        ') AS h' +
        (keys.length ? ' GROUP BY ' + select(keys) : '') +
        ')',
    );
  });
  const datasets = [...used].map(([d, fields]) => {
    const source = sources.get(d)!;
    const selected = ['row_number() OVER () AS rid'];
    for (const f of fields) {
      const expression = portable(f.expression);
      const sql = emit(expression, (n) =>
        n.kind === 'reference' ? source.column(n.parts.at(-1)!) : undefined,
      );
      selected.push(sql + ' AS ' + field(d, f));
    }
    for (const [name, id] of raw.get(d)!) selected.push(name + ' AS ' + id);
    return use(d) + ' AS (SELECT ' + select(selected) + ' FROM ' + source.sql + ' AS src)';
  });
  let from = 'b0',
    owner = 'b0';
  if (branches.length > 1) {
    if (keys.length) {
      const union = branches.map((_, i) => 'SELECT ' + select(keys) + ' FROM b' + i).join(' UNION ');
      ctes.push('groups_ AS (' + union + ')');
      owner = 'groups_';
      from =
        owner +
        branches
          .map(
            (_, i) =>
              ' LEFT JOIN b' +
              i +
              ' ON ' +
              keys.map((k) => 'b' + i + '.' + k + ' IS NOT DISTINCT FROM ' + owner + '.' + k).join(' AND '),
          )
          .join('');
    } else from = branches.map((_, i) => 'b' + i).join(' CROSS JOIN ');
  }
  const projected = [
    ...keys.map((k) => owner + '.' + k),
    ...measures.map((m) => emit(m.expression, (e) => values.get(e))),
  ];
  const sql =
    'WITH ' +
    [...datasets, ...ctes].join(',\n') +
    '\nSELECT ' +
    select(projected.map((s, i) => s + ' AS ' + quote(columns[i]!.sql_name))) +
    ' FROM ' +
    from;
  if (options.binding === 'json') assertDistinctColumns(columns);
  return {
    sql,
    columns,
    branches: branches.map((b) => ({
      dataset: b.home.name,
      relationships: b.steps.map((s) => s.relationship.name),
      components: b.components.length,
    })),
  };
}
export async function executeQuery(
  model: SemanticModel,
  query: WideQuery,
  execute: Executor,
  options: SqlOptions = {},
): Promise<QueryResult> {
  const { sql, columns } = compileQuery(model, query, { ...options, binding: 'json' });
  let data: Awaited<ReturnType<Executor>>;
  try {
    data = await execute(sql);
  } catch (error) {
    if (error instanceof Error && error.message.includes('Ossie requires a boolean filter'))
      throw new OssieError('E_INVALID_QUERY', 'Filter must return a boolean');
    throw error;
  }
  const rows = data.map((row) => {
    if (row.length !== columns.length)
      throw new OssieError('E_RESULT', 'Expected ' + columns.length + ' result columns');
    return Object.fromEntries(columns.map((col, i) => [col.name, row[i]!]));
  });
  return { columns, rows };
}
