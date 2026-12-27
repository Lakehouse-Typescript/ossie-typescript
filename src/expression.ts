import { ExpressionError, tokenize, type Token } from './names.js';

export interface SortItem {
  value: Expr;
  direction: 'ASC' | 'DESC';
  nulls: 'FIRST' | 'LAST';
}
export interface FrameBound {
  kind: 'PRECEDING' | 'FOLLOWING' | 'CURRENT ROW';
  offset?: Expr;
}
export interface WindowSpec {
  partition: Expr[];
  order: SortItem[];
  frame?: { unit: 'ROWS' | 'RANGE'; start: FrameBound; end?: FrameBound };
}
export interface Call {
  kind: 'call';
  name: string;
  args: Expr[];
  distinct: boolean;
  star: boolean;
  within: SortItem[];
  filter?: Expr;
  over?: WindowSpec;
}
export interface Reference {
  kind: 'reference';
  parts: string[];
}
export type Expr =
  | Reference
  | { kind: 'literal'; value: string }
  | { kind: 'operator'; op: string; args: Expr[] }
  | { kind: 'cast'; target: string; safe: boolean; value: Expr }
  | { kind: 'case'; operand?: Expr; branches: { when: Expr; then: Expr }[]; otherwise?: Expr }
  | Call;

const words = (s: string) => new Set(s.split(' '));
const reserved = words(
  'AND AS BETWEEN BY CASE CAST CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP DISTINCT ELSE END EXTRACT FALSE FROM ILIKE IN IS LIKE NOT NULL OR ORDER THEN TRUE TRY_CAST WHEN WHERE SELECT',
);
const aggregates = words(
  'SUM COUNT AVG MIN MAX STDDEV STDDEV_POP STDDEV_SAMP VARIANCE VAR_POP VAR_SAMP MEDIAN PERCENTILE_CONT PERCENTILE_DISC APPROX_COUNT_DISTINCT APPROX_PERCENTILE AGG',
);
const windows = words(
  'ROW_NUMBER RANK DENSE_RANK NTILE PERCENT_RANK CUME_DIST LAG LEAD FIRST_VALUE LAST_VALUE NTH_VALUE',
);
const parts = words('YEAR QUARTER MONTH WEEK DAY DAYOFWEEK DAYOFYEAR HOUR MINUTE SECOND MILLISECOND');
const partFunctions = words('EXTRACT DATEADD DATEDIFF DATE_PART DATE_TRUNC');
const arities = new Map<string, [number, number]>();
function functions(names: string, min: number, max = min) {
  for (const name of words(names)) arities.set(name, [min, max]);
}
functions(
  'PI CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP ROW_NUMBER RANK DENSE_RANK PERCENT_RANK CUME_DIST',
  0,
);
functions([...aggregates].join(' '), 1);
functions(
  'ABS FLOOR CEIL CEILING SIGN SQRT EXP LN LOG10 SIN COS TAN ASIN ACOS ATAN RADIANS DEGREES LENGTH LOWER UPPER TRIM LTRIM RTRIM ZEROIFNULL NULLIFZERO YEAR QUARTER MONTH DAY DAYOFYEAR DAYOFWEEK HOUR MINUTE SECOND NTILE FIRST_VALUE LAST_VALUE',
  1,
);
functions('ROUND TRUNC TRUNCATE', 1, 2);
functions('LAG LEAD', 1, 3);
functions(
  'APPROX_PERCENTILE NULLIF IFNULL NVL NTH_VALUE MOD POWER LOG ATAN2 LEFT RIGHT POSITION CHARINDEX CONTAINS STARTSWITH ENDSWITH REGEXP_LIKE REGEXP_EXTRACT REGEXP_COUNT DATE_TRUNC DATE_PART EXTRACT TO_CHAR',
  2,
);
functions('TO_DATE TO_TIMESTAMP', 1, 2);
functions('SUBSTRING', 2, 3);
functions('IF IFF NVL2 DATEADD DATEDIFF REPLACE SPLIT_PART REGEXP_REPLACE', 3);
functions('CONCAT COALESCE GREATEST LEAST', 2, Infinity);

export function isAggregateName(name: string): boolean {
  return aggregates.has(name);
}
export function isAggregate(e: Expr): e is Call & { over?: never } {
  return e.kind === 'call' && !e.over && isAggregateName(e.name);
}
export function children(e: Expr): Expr[] {
  switch (e.kind) {
    case 'reference':
    case 'literal':
      return [];
    case 'cast':
      return [e.value];
    case 'case':
      return [
        ...(e.operand ? [e.operand] : []),
        ...e.branches.flatMap((b) => [b.when, b.then]),
        ...(e.otherwise ? [e.otherwise] : []),
      ];
    case 'operator':
      return e.args;
    case 'call': {
      const result = [...e.args, ...e.within.map((s) => s.value)];
      if (e.filter) result.push(e.filter);
      if (e.over) {
        result.push(...e.over.partition, ...e.over.order.map((s) => s.value));
        const frame = e.over.frame;
        if (frame?.start.offset) result.push(frame.start.offset);
        if (frame?.end?.offset) result.push(frame.end.offset);
      }
      return result;
    }
  }
}
export function walkExpression(e: Expr, visit: (node: Expr) => boolean | void): void {
  if (visit(e) !== false) for (const child of children(e)) walkExpression(child, visit);
}
export function references(e: Expr): Reference[] {
  const refs: Reference[] = [];
  walkExpression(e, (n) => {
    if (n.kind === 'reference') refs.push(n);
  });
  return refs;
}
function operator(op: string, ...args: Expr[]): Expr {
  return { kind: 'operator', op, args };
}
function literal(value: string): Expr {
  return { kind: 'literal', value };
}

class Parser {
  index = 0;
  depth = 0;
  constructor(
    readonly tokens: Token[],
    readonly length: number,
    readonly syntaxOnly: boolean,
    readonly relational: boolean,
  ) {}
  get token() {
    return this.tokens[this.index];
  }
  get word(): string {
    return this.token?.upper ?? '';
  }
  fail(message: string): never {
    throw new ExpressionError(message, this.token?.start ?? this.length);
  }
  take(): string {
    if (!this.token) this.fail('Expected another token');
    return this.tokens[this.index++]!.text;
  }
  accept(word: string) {
    if (this.word !== word) return false;
    this.index++;
    return true;
  }
  expect(word: string) {
    if (!this.accept(word)) this.fail('Expected ' + word);
  }
  identifier(): string {
    if (this.token?.kind !== 'quoted' && (this.token?.kind !== 'word' || reserved.has(this.word)))
      this.fail('Expected an identifier');
    return this.take();
  }
  list<T>(read: () => T): T[] {
    const entries = [read()];
    while (this.accept(',')) entries.push(read());
    return entries;
  }
  expression(): Expr {
    if (++this.depth > 128) this.fail('Expression nesting exceeds 128 levels');
    let e = this.and();
    while (this.accept('OR')) e = operator('OR', e, this.and());
    this.depth--;
    return e;
  }
  and(): Expr {
    let e = this.predicate();
    while (this.accept('AND')) e = operator('AND', e, this.predicate());
    return e;
  }
  predicate(): Expr {
    let count = 0;
    while (this.accept('NOT')) count++;
    let e = this.value();
    if (['=', '<>', '!=', '<', '>', '<=', '>='].includes(this.word))
      e = operator(this.take(), e, this.value());
    else if (this.accept('IS')) {
      const op = this.accept('NOT') ? 'IS NOT' : 'IS';
      if (this.accept('NULL')) e = operator(op + ' NULL', e);
      else {
        this.expect('DISTINCT');
        this.expect('FROM');
        e = operator(op + ' DISTINCT FROM', e, this.value());
      }
    } else {
      const neg = this.accept('NOT') ? 'NOT ' : '';
      if (this.accept('BETWEEN')) {
        const low = this.value();
        this.expect('AND');
        e = operator(neg + 'BETWEEN', e, low, this.value());
      } else if (this.accept('IN')) {
        this.expect('(');
        const values = this.list(() => this.value());
        this.expect(')');
        e = operator(neg + 'IN', e, ...values);
      } else if (this.word === 'LIKE' || this.word === 'ILIKE')
        e = operator(neg + this.take().toUpperCase(), e, this.value());
      else if (neg) this.fail('Expected BETWEEN, IN or LIKE');
    }
    while (count-- > 0) e = operator('NOT', e);
    return e;
  }
  value(min = 1): Expr {
    const signs: string[] = [];
    while (['+', '-'].includes(this.word)) signs.push(this.take());
    let e = this.primary();
    while (signs.length) e = operator(signs.pop()!, e);
    while (true) {
      const precedence = ['*', '/', '%'].includes(this.word)
        ? 2
        : ['+', '-', '||'].includes(this.word)
          ? 1
          : 0;
      if (precedence < min) break;
      const op = this.take();
      e = operator(op, e, this.value(precedence + 1));
    }
    return e;
  }
  primary(): Expr {
    const t = this.token;
    if (!t) this.fail('Expected an expression');
    if (this.accept('(')) {
      const e = this.expression();
      this.expect(')');
      return e;
    }
    if (t.kind === 'number' || t.kind === 'string' || ['NULL', 'TRUE', 'FALSE'].includes(t.upper))
      return literal(this.take());
    if (
      ['DATE', 'TIMESTAMP', 'TIMESTAMP_NTZ', 'TIME'].includes(t.upper) &&
      this.tokens[this.index + 1]?.kind === 'string'
    )
      return literal(this.take().toUpperCase() + ' ' + this.take());
    if (['CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP'].includes(t.upper)) {
      this.take();
      if (this.accept('(')) this.expect(')');
      return literal(t.upper);
    }
    if (this.accept('CASE')) {
      const c: Extract<Expr, { kind: 'case' }> = { kind: 'case', branches: [] };
      if (this.word !== 'WHEN') c.operand = this.expression();
      do {
        this.expect('WHEN');
        const when = this.expression();
        this.expect('THEN');
        c.branches.push({ when, then: this.expression() });
      } while (this.word === 'WHEN');
      if (this.accept('ELSE')) c.otherwise = this.expression();
      this.expect('END');
      return c;
    }
    if (this.accept('CAST') || this.accept('TRY_CAST')) {
      this.expect('(');
      const value = this.expression();
      this.expect('AS');
      let target = this.identifier().toUpperCase();
      if (
        !this.syntaxOnly &&
        !/^(VARCHAR|STRING|INTEGER|INT|BIGINT|DECIMAL|NUMERIC|FLOAT|DOUBLE|BOOLEAN|DATE|TIMESTAMP|TIMESTAMP_NTZ|TIME)$/.test(
          target,
        )
      )
        this.fail('Unknown cast target ' + target);
      if (this.accept('(')) {
        const sizes = this.list(() => {
          if (!/^\d+$/.test(this.word)) this.fail('Expected a size');
          return this.take();
        });
        if (sizes.length > 2) this.fail('Too many sizes');
        target += '(' + sizes.join(', ') + ')';
        this.expect(')');
      }
      this.expect(')');
      return { kind: 'cast', safe: t.upper === 'TRY_CAST', target, value };
    }
    const name = t.upper === 'EXTRACT' ? this.take() : this.identifier();
    if (this.accept('(')) return this.call(name.toUpperCase());
    const path = [name];
    while (this.accept('.')) path.push(this.identifier());
    return { kind: 'reference', parts: path };
  }
  call(name: string): Call {
    const call: Call = { kind: 'call', name, args: [], star: false, distinct: false, within: [] };
    if (name === 'POSITION') {
      const sub = this.value();
      this.expect('IN');
      call.args = [sub, this.expression()];
    } else if (name === 'EXTRACT') {
      call.args = [literal("'" + this.identifier().toUpperCase() + "'")];
      this.expect('FROM');
      call.args.push(this.expression());
    } else if (this.accept('*')) call.star = true;
    else if (this.word !== ')') {
      call.distinct = this.accept('DISTINCT');
      call.args = this.list(() => this.expression());
    }
    this.expect(')');
    if (partFunctions.has(name) && call.args[0]) {
      const arg = call.args[0];
      const part =
        arg.kind === 'reference' && arg.parts.length === 1
          ? arg.parts[0]!.toUpperCase()
          : arg.kind === 'literal'
            ? arg.value.slice(1, -1).toUpperCase()
            : '';
      if (parts.has(part)) call.args[0] = literal("'" + part + "'");
      else if (!this.syntaxOnly) this.fail('Invalid date part for ' + name);
    }
    if (this.accept('WITHIN')) {
      this.expect('GROUP');
      this.expect('(');
      this.expect('ORDER');
      this.expect('BY');
      call.within = this.list(() => this.sortItem());
      this.expect(')');
    }
    if (this.accept('FILTER')) {
      this.expect('(');
      this.expect('WHERE');
      call.filter = this.expression();
      this.expect(')');
    }
    if (this.accept('OVER')) call.over = this.window();
    if (!this.syntaxOnly) this.check(call);
    return call;
  }
  check(call: Call) {
    const { name, star, distinct, args, filter, over, within } = call;
    const arity = arities.get(name);
    if (!arity) this.fail('Unknown portable function ' + name);
    if (star ? name !== 'COUNT' : args.length < arity[0] || args.length > arity[1])
      this.fail('Invalid arguments to ' + name);
    if (distinct && !['SUM', 'COUNT'].includes(name)) this.fail('Invalid DISTINCT on ' + name);
    if (filter && (!aggregates.has(name) || name === 'AGG')) this.fail('Invalid FILTER on ' + name);
    if (windows.has(name) && !over) this.fail(name + ' requires OVER');
    if (over && ((!windows.has(name) && !aggregates.has(name)) || name === 'AGG'))
      this.fail('Invalid OVER on ' + name);
    if (
      name === 'AGG' &&
      (args[0]?.kind !== 'reference' ||
        (args[0].parts.length !== 2 && !(this.relational && args[0].parts.length === 1)))
    )
      this.fail('AGG requires a qualified measure');
    if (name.startsWith('PERCENTILE_') ? within.length !== 1 : within.length > 0)
      this.fail('Invalid WITHIN GROUP for ' + name);
    if (isAggregate(call)) {
      for (const arg of [...args, ...within.map((item) => item.value)]) {
        walkExpression(arg, (n) => {
          if (isAggregate(n) || (n.kind === 'call' && n.over)) this.fail('Nested aggregate in ' + name);
        });
      }
    }
    if (filter)
      walkExpression(filter, (n) => {
        if (isAggregate(n) || (n.kind === 'call' && n.over))
          this.fail('Invalid aggregate or window in FILTER');
      });
  }
  sortItem(): SortItem {
    const value = this.expression();
    const direction = this.accept('DESC') ? 'DESC' : 'ASC';
    if (direction === 'ASC') this.accept('ASC');
    let nulls: SortItem['nulls'] = direction === 'ASC' ? 'LAST' : 'FIRST';
    if (this.accept('NULLS')) {
      if (this.accept('FIRST')) nulls = 'FIRST';
      else {
        this.expect('LAST');
        nulls = 'LAST';
      }
    }
    return { value, direction, nulls };
  }
  window(): WindowSpec {
    this.expect('(');
    const result: WindowSpec = { partition: [], order: [] };
    if (this.accept('PARTITION')) {
      this.expect('BY');
      result.partition = this.list(() => this.expression());
    }
    if (this.accept('ORDER')) {
      this.expect('BY');
      result.order = this.list(() => this.sortItem());
    }
    if (this.word === 'ROWS' || this.word === 'RANGE') {
      const unit = this.take().toUpperCase() as 'ROWS' | 'RANGE';
      const between = this.accept('BETWEEN');
      result.frame = { unit, start: this.bound() };
      if (between) {
        this.expect('AND');
        result.frame.end = this.bound();
      }
    }
    this.expect(')');
    return result;
  }
  bound(): FrameBound {
    if (this.accept('CURRENT')) {
      this.expect('ROW');
      return { kind: 'CURRENT ROW' };
    }
    const offset = this.accept('UNBOUNDED') ? {} : { offset: this.expression() };
    if (this.accept('PRECEDING')) return { kind: 'PRECEDING', ...offset };
    this.expect('FOLLOWING');
    return { kind: 'FOLLOWING', ...offset };
  }
}

export function parseExpression(
  sql: string,
  options: { syntaxOnly?: boolean; relational?: boolean } = {},
): Expr {
  const tokens = tokenize(sql);
  const parser = new Parser(tokens, sql.length, options.syntaxOnly ?? false, options.relational ?? false);
  const expr = parser.expression();
  if (parser.token) parser.fail('Unexpected ' + parser.token.text);
  const stack: [Expr, number][] = [[expr, 1]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (depth > 256) throw new ExpressionError('Expression tree exceeds 256 levels', 0);
    for (const c of children(node)) stack.push([c, depth + 1]);
  }
  return expr;
}
