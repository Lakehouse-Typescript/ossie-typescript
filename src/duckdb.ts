import type { Executor } from './wide.js';
import type { Json } from './types.js';
import { OssieError } from './types.js';

export interface Connection {
  runAndReadAll(sql: string): Promise<{
    columnNames(): string[];
    columnTypes?(): readonly unknown[];
    getRowsJS(): unknown[][];
    getRowsJson(): unknown[][];
    closeSync?(): void;
  }>;
}
export interface DuckDBOptions {
  /** Return DECIMAL and wide integer columns as strings, including small values in those columns. */
  numericMode?: 'safe' | 'exact';
}
export interface SqlResult {
  columns: string[];
  rows: Json[][];
}
// Normalize exponents and trailing zeroes before checking a DECIMAL round trip.
function decimalParts(text: string) {
  const [significand, power] = text.toLowerCase().split('e');
  const [whole = '', fraction = ''] = significand!.replace(/^-/, '').split('.');
  const all = (whole + fraction).replace(/^0+/, '');
  if (!all) return '0';
  const significant = all.replace(/0+$/, '');
  return (
    (text.startsWith('-') ? '-' : '') +
    significant +
    'e' +
    (Number(power ?? 0) - fraction.length + all.length - significant.length)
  );
}
function decimal(text: string): number {
  const numeric = Number(text);
  const canonical = String(numeric);
  // Most totals already match their JSON spelling, apart from trailing fractional zeroes.
  if (
    (!Number.isInteger(numeric) || Number.isSafeInteger(numeric)) &&
    (text === canonical ||
      (text.includes('.') && text.replace(/\.?0+$/, '') === canonical) ||
      decimalParts(text) === decimalParts(canonical))
  )
    return numeric;
  throw new OssieError(
    'E_RESULT_RANGE',
    "Decimal would lose precision as a JSON number. Use numericMode 'exact' for exact text.",
  );
}
function integer(value: number | bigint | string): number {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric))
    throw new OssieError('E_RESULT_RANGE', 'Integer outside the safe JSON number range');
  return numeric;
}
function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new OssieError('E_RESULT_RANGE', 'Expected a finite JSON number');
  return value;
}
// Both drivers retain DECIMAL scale in JSON. Only the native reader always encodes BIGINT as text.
function decoder(type: string, exact: boolean): (value: unknown) => Json {
  if (/^DECIMAL(?:\(\d+,\s*\d+\))?$/.test(type))
    return (value) => {
      if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))
        throw new OssieError(
          'E_RESULT_RANGE',
          'Configure the driver to return DECIMAL as text to preserve precision.',
        );
      return exact ? value : decimal(value);
    };
  if (/^(?:U?BIGINT|U?HUGEINT|BIGNUM)$/.test(type))
    return (value) => {
      if (typeof value === 'number') return exact ? String(integer(value)) : integer(value);
      if (typeof value !== 'bigint' && !(typeof value === 'string' && /^-?\d+$/.test(value)))
        throw new OssieError('E_RESULT_RANGE', 'Expected an integer or integer text');
      return exact ? String(value) : integer(value);
    };
  if (type === 'FLOAT' || type === 'DOUBLE') return finite;
  return (value) => value as Json;
}
// Older readers expose values and their JSON encodings without SQL type information.
function cell(value: unknown, encoded: unknown): Json {
  if (typeof value === 'bigint') {
    if (typeof encoded === 'string' && encoded.includes(':')) return encoded;
    return integer(value);
  }
  if (typeof value === 'number') {
    finite(value);
    if (typeof encoded === 'string' && /^-?\d+(?:\.\d+)?$/.test(encoded)) return decimal(encoded);
    return value;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  return encoded as Json;
}
export async function runSql(
  connection: Connection,
  sql: string,
  options: DuckDBOptions = {},
): Promise<SqlResult> {
  const result = await connection.runAndReadAll(sql);
  try {
    const columns = result.columnNames();
    const types = result.columnTypes?.();
    const exact = options.numericMode === 'exact';
    if (types && types.length === columns.length) {
      const decode = types.map((type) => decoder(String(type), exact));
      const rows = result
        .getRowsJson()
        .map((row) => row.map((value, j) => (value === null ? null : decode[j]!(value))));
      return { columns, rows };
    }
    if (exact)
      throw new OssieError(
        'E_RESULT_RANGE',
        "Use a DuckDB reader with columnTypes() for numericMode 'exact'.",
      );
    const encoded = result.getRowsJson();
    const rows = result.getRowsJS().map((row, i) => row.map((value, j) => cell(value, encoded[i]![j])));
    return { columns, rows };
  } finally {
    result.closeSync?.();
  }
}
export function duckdbExecutor(connection: Connection, options?: DuckDBOptions): Executor {
  return async (sql) => (await runSql(connection, sql, options)).rows;
}
