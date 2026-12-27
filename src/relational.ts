import { type Token, key, lookup, normalize, quote, tokenize, unquote } from './names.js';
import { type SemanticModel } from './types.js';
import { assertModel } from './validation.js';
import { type Measure, makeMeasure, type Relation, measureError, relationFor } from './measures.js';
import { isAggregateName, parseExpression, type Expr, type Reference } from './expression.js';
import { emit, type SqlOptions, unsupported } from './sql.js';

interface Block {
  sql: string;
  columns: Relation;
}
type Scope = Map<string, Relation>;
const boundaries = new Set(
  'ON WHERE GROUP ORDER JOIN INNER LEFT OUTER RIGHT FULL CROSS NATURAL USING HAVING LIMIT OFFSET QUALIFY UNION INTERSECT EXCEPT WINDOW'.split(
    ' ',
  ),
);
const special = new Set(
  'GREATEST LEAST DATEDIFF DATEADD EXTRACT DATE_PART DAYOFWEEK TO_DATE TO_TIMESTAMP TO_CHAR STARTSWITH ENDSWITH CHARINDEX NVL NVL2 IFF REGEXP_LIKE REGEXP_COUNT REGEXP_REPLACE ZEROIFNULL NULLIFZERO TRUNCATE APPROX_PERCENTILE'.split(
    ' ',
  ),
);
function identifier(t: Token | undefined) {
  return t?.kind === 'word' || t?.kind === 'quoted';
}
function measure(scope: Scope, parts: string[]): Measure | undefined {
  const name = key(parts.at(-1)!);
  if (parts.length === 2) return scope.get(key(parts[0]!))?.get(name) ?? undefined;
  const sources = [...scope.values()].filter((columns) => columns.has(name));
  if (sources.length > 1 && sources.some((s) => s.get(name))) measureError('Ambiguous measure ' + name);
  return sources[0]?.get(name) ?? undefined;
}

/** Expand a trusted SELECT over the model's relations into DuckDB SQL. */
export function compileRelational(model: SemanticModel, sql: string, options: SqlOptions = {}): string {
  const result = compileRelation(model, sql, options);
  for (const [name, m] of result.columns)
    if (m) measureError('Evaluate ' + name + ' with AGG before returning it');
  return result.sql;
}

/** Preserve unevaluated measures for use as a source in a second model. */
export function compileRelation(
  model: SemanticModel,
  sql: string,
  options: SqlOptions = {},
): import('./measures.js').CompiledRelation {
  assertModel(model);
  const tokens = tokenize(sql);
  if (tokens.at(-1)?.text === ';') tokens.pop();
  if (!tokens.length || tokens.some((t) => t.text === ';')) unsupported('Expected one SELECT statement');
  return new Expander(model, tokens, options).query(0, tokens.length, new Map());
}

class Expander {
  pairs = new Map<number, number>();
  constructor(
    readonly model: SemanticModel,
    readonly tokens: Token[],
    readonly options: SqlOptions,
  ) {
    const stack: number[] = [];
    for (const [i, t] of tokens.entries()) {
      if (t.text === '(') stack.push(i);
      if (t.text === ')') {
        const start = stack.pop();
        if (start === undefined) unsupported('Unbalanced parentheses');
        this.pairs.set(start, i);
      }
    }
    if (stack.length) unsupported('Unbalanced parentheses');
  }
  word(i: number) {
    return this.tokens[i]?.upper ?? '';
  }
  raw(i: number) {
    return this.tokens[i]?.text ?? '';
  }
  text(start: number, end: number) {
    return this.tokens
      .slice(start, end)
      .map((t) => t.text)
      .join(' ');
  }
  top(start: number, end: number) {
    const indices: number[] = [];
    for (let i = start; i < end; i++) {
      indices.push(i);
      i = this.pairs.get(i) ?? i;
    }
    return indices;
  }
  name(start: number, end: number) {
    if (end - start === 1 && identifier(this.tokens[start])) return [this.raw(start)];
    if (
      end - start === 3 &&
      identifier(this.tokens[start]) &&
      this.word(start + 1) === '.' &&
      identifier(this.tokens[start + 2])
    )
      return [this.raw(start), this.raw(start + 2)];
    return undefined;
  }
  query(start: number, end: number, outer: Scope): Block {
    const ctes = new Map(outer),
      prefix: string[] = [];
    if (this.word(start) === 'WITH') {
      do {
        const name = this.raw(++start);
        if (this.word(start + 1) !== 'AS' || this.word(start + 2) !== '(')
          unsupported('Expected a named CTE');
        const close = this.pairs.get(start + 2)!;
        const sub = this.query(start + 3, close, ctes);
        ctes.set(key(name), sub.columns);
        prefix.push(name + ' AS (' + sub.sql + ')');
        start = close + 1;
      } while (this.word(start) === ',');
    }
    if (this.word(start) !== 'SELECT') unsupported('Expected a SELECT statement');
    const union = this.top(start, end).find((i) => ['UNION', 'EXCEPT', 'INTERSECT'].includes(this.word(i)));
    const result = this.select(start, union ?? end, ctes);
    if (union !== undefined) {
      const next = union + (['ALL', 'DISTINCT'].includes(this.word(union + 1)) ? 2 : 1);
      const right = this.query(next, end, ctes);
      if ([...result.columns.values(), ...right.columns.values()].some(Boolean))
        measureError('Evaluate measures before a set operation');
      result.sql += ' ' + this.text(union, next) + ' ' + right.sql;
    }
    if (prefix.length) result.sql = 'WITH ' + prefix.join(', ') + ' ' + result.sql;
    return result;
  }
  select(start: number, end: number, ctes: Scope): Block {
    const scope: Scope = new Map(),
      columns: Relation = new Map();
    const edits = new Map<number, { next: number; sql: string }>();
    const top = this.top(start, end);
    const from = top.find((i) => this.word(i) === 'FROM' && this.word(i - 1) !== 'DISTINCT') ?? end;
    const sources = top.filter((i) => i === from || this.word(i) === 'JOIN');
    for (const i of sources) {
      const pos = i + 1;
      let next = pos + 1,
        block: Block,
        defaultAlias = this.raw(pos);
      if (this.word(pos) === '(') {
        next = this.pairs.get(pos)! + 1;
        const sub = this.query(pos + 1, next - 1, ctes);
        block = { sql: '(' + sub.sql + ')', columns: sub.columns };
        defaultAlias = '';
      } else {
        let dataset;
        if (this.word(next) === '.') {
          if (key(defaultAlias) !== normalize(this.model.name)) unsupported('Unknown model ' + defaultAlias);
          defaultAlias = this.raw(pos + 2);
          dataset = lookup(this.model.datasets, defaultAlias);
          next += 2;
        } else if (!ctes.has(key(defaultAlias))) dataset = lookup(this.model.datasets, defaultAlias);
        if (dataset) block = relationFor(dataset, this.options);
        else {
          const columns = ctes.get(key(defaultAlias));
          if (!columns) unsupported('Unknown relation ' + defaultAlias);
          block = { columns, sql: defaultAlias };
        }
      }
      let alias = defaultAlias;
      if (this.word(next) === 'AS') {
        alias = this.raw(next + 1);
        next += 2;
      } else if (next < end && identifier(this.tokens[next]) && !boundaries.has(this.word(next)))
        alias = this.raw(next++);
      if (!alias) alias = 'derived_' + pos;
      if (scope.has(key(alias))) unsupported('Repeated relation name ' + alias);
      const natural = top
        .filter(
          (j) =>
            j < i &&
            boundaries.has(this.word(j)) &&
            !['INNER', 'LEFT', 'OUTER', 'RIGHT', 'FULL'].includes(this.word(j)),
        )
        .at(-1);
      if (natural !== undefined && this.word(natural) === 'NATURAL') {
        const left = new Map([...scope.values()].flatMap((c) => [...c]));
        const common = [...block.columns.keys()].filter((k) => left.has(k));
        if (common.some((k) => left.get(k) || block.columns.get(k)))
          measureError('Measures cannot be NATURAL JOIN keys');
        if (!common.length) {
          edits.set(natural, { next: natural + 1, sql: '' });
          edits.set(pos, { next, sql: block.sql + ' AS ' + quote(unquote(alias)) + ' ON TRUE' });
        }
      }
      scope.set(key(alias), block.columns);
      if (!edits.has(pos)) edits.set(pos, { next, sql: block.sql + ' AS ' + quote(unquote(alias)) });
    }
    const begin = start + (['DISTINCT', 'ALL'].includes(this.word(start + 1)) ? 2 : 1);
    const ends = top.filter((i) => i < from && this.word(i) === ',');
    let pos = begin;
    const resolve = (ref: Reference) => {
      const m = measure(scope, ref.parts);
      if (!m) measureError('Expected a measure: ' + ref.parts.join('.'));
      return { measure: m, value: ref.parts.map((p) => quote(unquote(p))).join('.') };
    };
    const scalar = (node: Expr) => {
      if (node.kind === 'reference' && measure(scope, node.parts))
        measureError('Use AGG to evaluate ' + node.parts.join('.'));
      return undefined;
    };
    const pass = new Set<number>();
    function project(name: string, value: Measure | null) {
      // A later field with the same name must never hide an unevaluated measure.
      if (columns.has(name) && (value || columns.get(name)))
        measureError('Give each projected measure a unique alias: ' + name);
      columns.set(name, value);
    }
    for (const stop of [...ends, from]) {
      const as = this.top(pos, stop).find((i) => this.word(i) === 'AS');
      const exprEnd = as ?? stop;
      const ref = this.name(pos, exprEnd);
      if (this.word(pos) === 'METRIC' && this.word(pos + 1) === '(') {
        const close = this.pairs.get(pos + 1)!;
        if (close + 1 !== exprEnd || as === undefined || as + 2 !== stop || !identifier(this.tokens[as + 1]))
          measureError('Use METRIC(expression) AS name as a complete select item');
        const name = this.raw(as + 1);
        const expr = parseExpression(this.text(pos + 2, close), { relational: true });
        const m = makeMeasure(expr, name, scalar, resolve);
        project(key(name), m);
        edits.set(pos, { next: exprEnd, sql: m.pack });
      } else if (this.word(exprEnd - 1) === '*' && (exprEnd - pos === 1 || this.word(exprEnd - 2) === '.')) {
        for (const [name, cols] of scope)
          if (exprEnd - pos === 1 || key(this.raw(pos)) === name) for (const [k, v] of cols) project(k, v);
      } else {
        const name = as === undefined ? ref?.at(-1) : this.raw(as + 1);
        const m = ref ? measure(scope, ref) : undefined;
        if (name) project(key(name), m ?? null);
        if (m) pass.add(pos);
      }
      pos = stop + 1;
    }
    const carriesMeasures = [...columns.values()].some(Boolean);
    if (carriesMeasures && this.word(start + 1) === 'DISTINCT')
      measureError('Evaluate measures before DISTINCT');
    const outerTokens = new Set(top);
    let clause = 'SELECT',
      nestedUntil = -1;
    function checkEvaluation(i: number) {
      if (!['SELECT', 'HAVING', 'ORDER'].includes(clause) || i < nestedUntil)
        measureError('Evaluate AGG in SELECT, HAVING or ORDER BY at the current grouping level');
      if (carriesMeasures) measureError('Evaluate measures before grouping');
    }
    const result: string[] = [];
    for (let i = start; i < end; i++) {
      const edit = edits.get(i);
      if (edit) {
        result.push(edit.sql);
        i = edit.next - 1;
        continue;
      }
      const token = this.word(i),
        next = this.word(i + 1);
      if (i >= from && outerTokens.has(i) && this.word(i - 1) !== '.') {
        if (
          i === from ||
          ['ON', 'WHERE', 'HAVING', 'QUALIFY', 'LIMIT', 'OFFSET', 'WINDOW'].includes(token) ||
          (['ORDER', 'GROUP'].includes(token) && next === 'BY')
        )
          clause = token;
        if (carriesMeasures && (clause === 'GROUP' || clause === 'HAVING'))
          measureError('Evaluate measures before grouping');
      }
      if (next === '(' && token !== 'AGG' && isAggregateName(token)) {
        let close = this.pairs.get(i + 1)!;
        if (this.word(close + 1) === 'WITHIN' && this.word(close + 2) === 'GROUP')
          close = this.pairs.get(close + 3) ?? close;
        if (this.word(close + 1) === 'FILTER') close = this.pairs.get(close + 2) ?? close;
        if (this.word(close + 1) !== 'OVER') {
          if (carriesMeasures) measureError('Evaluate measures before grouping');
          nestedUntil = Math.max(nestedUntil, close);
        }
      }
      if (token === '(' && ['SELECT', 'WITH'].includes(next)) {
        const close = this.pairs.get(i)!;
        const sub = this.query(i + 1, close, ctes);
        if ([...sub.columns.values()].some(Boolean)) measureError('A scalar subquery must evaluate measures');
        result.push('(' + sub.sql + ')');
        i = close;
        continue;
      }
      if (token === 'USING' && next === '(') {
        for (let j = i + 2; j < this.pairs.get(i + 1)!; j++)
          if ([...scope.values()].some((s) => s.get(key(this.raw(j)))))
            measureError('Measures cannot be JOIN keys');
      }
      if (token === 'AGG' && next === '(') {
        checkEvaluation(i);
        const close = this.pairs.get(i + 1)!,
          parts = this.name(i + 2, close);
        if (!parts || ['FILTER', 'OVER'].includes(this.word(close + 1)))
          measureError('Expected AGG of a single measure');
        const m = measure(scope, parts);
        if (!m) measureError('Unknown measure ' + parts.join('.'));
        const column = parts.map((p) => quote(unquote(p))).join('.');
        result.push('(' + m.aggregate(column) + ')');
        i = close;
        continue;
      }
      if (special.has(token) && next === '(') {
        const close = this.pairs.get(i + 1)!;
        const expr = parseExpression(this.text(i, close + 1), { relational: true });
        result.push(
          emit(expr, (n) => {
            if (n.kind === 'call' && n.name === 'AGG' && n.args[0]?.kind === 'reference') {
              checkEvaluation(i);
              const m = resolve(n.args[0]);
              return m.measure.aggregate(m.value);
            }
            return scalar(n);
          }),
        );
        i = close;
        continue;
      }
      if (token === 'METRIC' && next === '(') unsupported('Define measures in dataset metrics');
      if (
        identifier(this.tokens[i]) &&
        this.word(i - 1) !== '.' &&
        this.word(i - 1) !== 'AS' &&
        next !== '(' &&
        !pass.has(i)
      ) {
        const ref = this.name(i, next === '.' ? i + 3 : i + 1);
        // ORDER BY can reference the evaluated alias even when it shadows an input measure.
        const alias = clause === 'ORDER' && ref?.length === 1 ? columns.get(key(ref[0]!)) : undefined;
        if (ref && (alias === undefined ? measure(scope, ref) : alias))
          measureError('Use AGG to evaluate ' + ref.join('.'));
      }
      const value = token === 'TIMESTAMP_NTZ' ? 'TIMESTAMP' : this.raw(i);
      result.push(value);
      if (token === 'DESC' && next !== 'NULLS') {
        const window = [...this.pairs].some(([a, b]) => a < i && b > i && this.word(a - 1) === 'OVER');
        if (window) result.push('NULLS FIRST');
      }
    }
    return { sql: result.join(' '), columns };
  }
}
