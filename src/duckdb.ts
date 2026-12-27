import type { Executor } from './wide.js';
import type { Json } from './types.js';
import { OssieError } from './types.js';

export interface Connection {
  runAndReadAll(sql: string): Promise<{
    columnNames(): string[];
    getRowsJS(): unknown[][];
    getRowsJson(): unknown[][];
    closeSync?(): void;
  }>;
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
function cell(value: unknown, encoded: unknown): Json {
  if (typeof value === 'bigint') {
    if (typeof encoded === 'string' && encoded.includes(':')) return encoded;
    if (!Number.isSafeInteger(Number(value)))
      throw new OssieError('E_RESULT_RANGE', 'Integer outside the safe JSON number range');
    return Number(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new OssieError('E_RESULT_RANGE', 'Expected a finite JSON number');
    if (typeof encoded === 'string' && /^-?\d+(?:\.\d+)?$/.test(encoded)) {
      const numeric = Number(encoded);
      if (
        decimalParts(encoded) !== decimalParts(String(numeric)) ||
        (Number.isInteger(numeric) && !Number.isSafeInteger(numeric))
      )
        throw new OssieError(
          'E_RESULT_RANGE',
          'Decimal would lose precision as a JSON number. Cast the result to VARCHAR for exact text.',
        );
      return numeric;
    }
    return value;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  return encoded as Json;
}
export async function runSql(connection: Connection, sql: string): Promise<SqlResult> {
  const result = await connection.runAndReadAll(sql);
  try {
    const encoded = result.getRowsJson();
    const rows = result.getRowsJS().map((row, i) => row.map((value, j) => cell(value, encoded[i]![j])));
    return { columns: result.columnNames(), rows };
  } finally {
    result.closeSync?.();
  }
}
export function duckdbExecutor(connection: Connection): Executor {
  return async (sql) => (await runSql(connection, sql)).rows;
}
