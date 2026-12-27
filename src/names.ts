export type Token = {
  kind: 'word' | 'quoted' | 'number' | 'string' | 'symbol';
  text: string;
  upper: string;
  start: number;
  end: number;
};
export const regular = /^[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}_$]*$/u;
export function normalize(name: string): string {
  return regular.test(name) ? name.toUpperCase() : name;
}
export function quote(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}
export function display(name: string): string {
  return regular.test(name) ? name : quote(name);
}
export function unquote(raw: string): string {
  return raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw;
}
export function key(raw: string): string {
  return raw.startsWith('"') ? unquote(raw) : raw.toUpperCase();
}
export function lookup<T extends { name: string }>(
  items: readonly T[] | undefined,
  raw: string,
): T | undefined {
  return items?.find((item) => normalize(item.name) === key(raw));
}

export class ExpressionError extends SyntaxError {
  override name = 'ExpressionError';
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(message + ' at offset ' + offset);
  }
}

export function tokenize(text: string): Token[] {
  const re =
    /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")+"|[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}_$]*|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|<>|!=|<=|>=|\|\||[.,()+*/%=<>;-]/uy;
  const tokens: Token[] = [];
  while (re.lastIndex < text.length) {
    const start = re.lastIndex;
    const match = re.exec(text);
    if (!match) throw new ExpressionError('Unexpected ' + JSON.stringify(text[start]), start);
    const raw = match[0];
    if (raw === '/' && text[start + 1] === '*') throw new ExpressionError('Unclosed comment', start);
    if (/^\s|^--|^\/\*/u.test(raw)) continue;
    const kind = raw.startsWith('"')
      ? 'quoted'
      : raw.startsWith("'")
        ? 'string'
        : regular.test(raw)
          ? 'word'
          : /^(?:\d|\.\d)/.test(raw)
            ? 'number'
            : 'symbol';
    if ((kind === 'word' || kind === 'quoted') && [...unquote(raw)].length > 128)
      throw new ExpressionError('Identifier exceeds 128 characters', start);
    tokens.push({
      kind,
      text: raw,
      upper: kind === 'word' ? raw.toUpperCase() : raw,
      start,
      end: re.lastIndex,
    });
  }
  return tokens;
}

export function splitReference(name: string): string[] {
  const tokens = tokenize(name);
  if (
    !tokens.length ||
    tokens.length % 2 === 0 ||
    tokens.some((t, i) => (i % 2 ? t.text !== '.' : t.kind !== 'word' && t.kind !== 'quoted'))
  )
    throw new ExpressionError('Expected a reference', 0);
  return tokens.filter((_, i) => i % 2 === 0).map((t) => t.text);
}
