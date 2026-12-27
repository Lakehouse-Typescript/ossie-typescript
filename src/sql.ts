import type { Expr, FrameBound, SortItem, WindowSpec } from './expression.js';
import { parseExpression } from './expression.js';
import { quote, splitReference, tokenize, unquote } from './names.js';
import { OssieError, type Expression, type Source } from './types.js';

export interface SqlOptions {
  /** Map a dataset name to a trusted, precompiled source relation. */
  measureSources?: ReadonlyMap<string, import('./measures.js').CompiledRelation>;
  /** Enable only for models from a trusted source. The query text is passed to DuckDB. */
  allowQuerySources?: boolean;
}
export function unsupported(message: string): never {
  throw new OssieError('E_UNSUPPORTED_QUERY', message);
}
export function portable(expression: Expression): Expr {
  return expression.sql ? parseExpression(expression.sql) : unsupported('This member needs portable SQL');
}
export function sourceSql(source: Source, options: SqlOptions): string {
  if (typeof source !== 'string') return source.identifier.map(quote).join('.');
  if (/^\s*(select|with)\b/i.test(source)) {
    if (!options.allowQuerySources) unsupported('Enable allowQuerySources for a trusted query source');
    const sql = source.trim().replace(/;$/, '');
    if (tokenize(sql).some((t) => t.text === ';')) unsupported('Expected one query source');
    return '(\n' + sql + '\n)';
  }
  try {
    return splitReference(source)
      .map((name) => quote(unquote(name)))
      .join('.');
  } catch {
    return unsupported('Expected a table identifier or a trusted SELECT source');
  }
}
const formats: Record<string, string> = {
  YYYY: '%Y',
  YY: '%y',
  MM: '%m',
  MON: '%b',
  MONTH: '%B',
  DD: '%d',
  DY: '%a',
  DAY: '%A',
  HH24: '%H',
  HH12: '%I',
  HH: '%I',
  MI: '%M',
  SS: '%S',
  AM: '%p',
  PM: '%p',
};
function dateFormat(format: string): string {
  if (!/^'(?:[^']|'')*'$/.test(format)) unsupported('Expected a literal date format');
  // Consume the longest token first so MONTH and HH24 keep their full meaning.
  return format.replace(/YYYY|YY|MONTH|MON|MM|DD|DY|DAY|HH24|HH12|HH|MI|SS|AM|PM|%|[a-z]/gi, (token) => {
    if (token === '%') return '%%';
    return formats[token.toUpperCase()] ?? unsupported('Unknown date format token ' + token);
  });
}
export function duckFunction(name: string, args: string[]): string {
  const [a, b, c] = args;
  switch (name) {
    case 'GREATEST':
    case 'LEAST':
      return (
        '(CASE WHEN ' +
        args.map((arg) => '(' + arg + ') IS NULL').join(' OR ') +
        ' THEN NULL ELSE ' +
        name +
        '(' +
        args.join(', ') +
        ') END)'
      );
    case 'POSITION':
    case 'CHARINDEX':
      return 'strpos(' + b + ', ' + a + ')';
    case 'DATE_PART':
    case 'EXTRACT':
      return 'date_part(' + (a?.toUpperCase() === "'DAYOFWEEK'" ? "'isodow'" : a) + ', ' + b + ')';
    case 'DAYOFWEEK':
      return 'isodow(' + a + ')';
    case 'DATEDIFF':
      return a?.toUpperCase() === "'WEEK'"
        ? "(date_diff('day', date_trunc('week', " + b + "), date_trunc('week', " + c + ')) // 7)'
        : 'date_diff(' + args.join(', ') + ')';
    case 'DATEADD':
      return '(' + c + ' + (' + b + ') * INTERVAL 1 ' + a!.slice(1, -1) + ')';
    case 'NVL2':
      return 'if((' + a + ') IS NULL, ' + c + ', ' + b + ')';
    case 'ZEROIFNULL':
      return 'coalesce(' + a + ', 0)';
    case 'NULLIFZERO':
      return 'nullif(' + a + ', 0)';
    case 'LOG':
      return '(ln(' + b + ') / ln(' + a + '))';
    case 'REGEXP_COUNT':
      return 'len(regexp_extract_all(' + a + ', ' + b + '))';
    case 'REGEXP_REPLACE':
      return 'regexp_replace(' + args.join(', ') + ", 'g')";
    case 'TO_DATE':
    case 'TO_TIMESTAMP':
      if (b === undefined) return 'CAST(' + a + ' AS ' + (name === 'TO_DATE' ? 'DATE' : 'TIMESTAMP') + ')';
      return (
        'CAST(strptime(' +
        a +
        ', ' +
        dateFormat(b) +
        ') AS ' +
        (name === 'TO_DATE' ? 'DATE' : 'TIMESTAMP') +
        ')'
      );
    case 'TO_CHAR':
      return 'strftime(' + a + ', ' + dateFormat(b!) + ')';
    case 'AGG':
      return unsupported('The source must expose a measure relation to evaluate AGG');
  }
  const mapped: Record<string, string> = {
    STARTSWITH: 'starts_with',
    ENDSWITH: 'ends_with',
    IFF: 'if',
    NVL: 'coalesce',
    TRUNCATE: 'trunc',
    REGEXP_LIKE: 'regexp_matches',
    APPROX_PERCENTILE: 'approx_quantile',
  };
  return (mapped[name] ?? name) + '(' + args.join(', ') + ')';
}

export type Rewrite = (e: Expr) => string | undefined;
/** Render a validated expression. Substitutions are whole nodes, never substrings of SQL. */
export function emit(root: Expr, substitute?: Rewrite): string {
  const sort = (item: SortItem) => render(item.value) + ' ' + item.direction + ' NULLS ' + item.nulls;
  const bound = (b: FrameBound) =>
    b.kind === 'CURRENT ROW' ? b.kind : (b.offset ? render(b.offset) : 'UNBOUNDED') + ' ' + b.kind;
  function window(w: WindowSpec) {
    const parts: string[] = [];
    if (w.partition.length) parts.push('PARTITION BY ' + w.partition.map(render).join(', '));
    if (w.order.length) parts.push('ORDER BY ' + w.order.map(sort).join(', '));
    if (w.frame) {
      const { unit, start, end } = w.frame;
      parts.push(unit + ' ' + (end ? 'BETWEEN ' + bound(start) + ' AND ' + bound(end) : bound(start)));
    }
    return ' OVER (' + parts.join(' ') + ')';
  }
  function render(e: Expr): string {
    const sql = substitute?.(e);
    if (sql !== undefined) return sql;
    switch (e.kind) {
      case 'reference':
        return e.parts.map((p) => quote(unquote(p))).join('.');
      case 'literal':
        return e.value.replace(/^TIMESTAMP_NTZ /, 'TIMESTAMP ');
      case 'case':
        return (
          '(CASE ' +
          (e.operand ? render(e.operand) + ' ' : '') +
          e.branches.map((b) => 'WHEN ' + render(b.when) + ' THEN ' + render(b.then)).join(' ') +
          (e.otherwise ? ' ELSE ' + render(e.otherwise) : '') +
          ' END)'
        );
      case 'cast':
        return (
          (e.safe ? 'TRY_CAST' : 'CAST') +
          '(' +
          render(e.value) +
          ' AS ' +
          e.target.replace('TIMESTAMP_NTZ', 'TIMESTAMP') +
          ')'
        );
      case 'operator': {
        const args = e.args.map(render),
          op = e.op;
        if (op.endsWith('BETWEEN')) return '(' + args[0] + ' ' + op + ' ' + args[1] + ' AND ' + args[2] + ')';
        if (op === 'IN' || op === 'NOT IN')
          return '(' + args[0] + ' ' + op + ' (' + args.slice(1).join(', ') + '))';
        if (args.length === 1)
          return '(' + (op.startsWith('IS ') ? args[0] + ' ' + op : op + ' ' + args[0]) + ')';
        return '(' + args[0] + ' ' + op + ' ' + args[1] + ')';
      }
      case 'call': {
        const args = e.star ? ['*'] : e.args.map(render);
        if (e.distinct) args[0] = 'DISTINCT ' + args[0];
        return (
          duckFunction(e.name, args) +
          (e.within.length ? ' WITHIN GROUP (ORDER BY ' + e.within.map(sort).join(', ') + ')' : '') +
          (e.filter ? ' FILTER (WHERE ' + render(e.filter) + ')' : '') +
          (e.over ? window(e.over) : '')
        );
      }
    }
  }
  return render(root);
}
export function compileExpression(sql: string): string {
  return emit(parseExpression(sql));
}
