import {
  type LegacyDocument,
  type LegacyMetric,
  type LegacyModel,
  type SemanticModel,
  type NonportableExtension,
  type Json,
  OssieError,
  VERSION,
} from './types.js';
import { normalize, display } from './names.js';
import { decode } from './codec.js';
import { assertDocument, assertModel } from './validation.js';

function extensionData(text: string): Record<string, Json> {
  const data = decode(text, 'json');
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new OssieError('E_EXTENSION', 'A legacy extension needs a JSON object');
  return data as Record<string, Json>;
}
function migrateNamed<T extends Pick<LegacyModel, 'name' | 'custom_extensions'>>(entry: T) {
  const { custom_extensions, ...rest } = entry;
  const extensions: NonportableExtension[] | undefined = custom_extensions?.map((e) => ({
    vendor_name: e.vendor_name,
    data: extensionData(e.data),
  }));
  return { ...rest, ...(extensions ? { nonportable_extensions: extensions } : {}) };
}
/** Split a legacy bundle without choosing a model on the caller's behalf. */
export function migrateLegacy(
  document: LegacyDocument,
  options: { promoteAnsiSql?: boolean; declareKeyFields?: boolean } = {},
): SemanticModel[] {
  assertDocument(document, { kind: 'legacy' });
  if (!document.semantic_model.length)
    throw new OssieError('E_EMPTY_MODEL', 'The bundle contains zero models');
  function member<T extends LegacyMetric>(item: T) {
    const { expression, ...rest } = migrateNamed(item);
    const sql = options.promoteAnsiSql
      ? expression.dialects.find((d) => d.dialect === 'ANSI_SQL')?.expression
      : undefined;
    return {
      ...rest,
      expression: { nonportable_dialects: expression.dialects, ...(sql !== undefined ? { sql } : {}) },
    };
  }
  return document.semantic_model.map((model) => {
    const { datasets, metrics, relationships, ...meta } = migrateNamed(model);
    const result: SemanticModel = {
      ...meta,
      version: VERSION,
      datasets: datasets.map((d) => {
        const { fields, ...rest } = migrateNamed(d);
        return { ...rest, ...(fields ? { fields: fields.map(member) } : {}) };
      }),
      ...(metrics ? { metrics: metrics.map(member) } : {}),
      ...(relationships ? { relationships: relationships.map(migrateNamed) } : {}),
    };
    if (options.declareKeyFields) {
      for (const d of result.datasets) {
        const columns = [...(d.primary_key ?? []), ...(d.unique_keys?.flat() ?? [])];
        for (const r of result.relationships ?? []) {
          if (normalize(r.from) === normalize(d.name)) columns.push(...r.from_columns);
          if (normalize(r.to) === normalize(d.name)) columns.push(...r.to_columns);
        }
        for (const col of columns) {
          if (!d.fields?.some((f) => normalize(f.name) === normalize(col))) {
            (d.fields ??= []).push({ name: col, expression: { sql: display(col) } });
          }
        }
      }
    }
    assertModel(result);
    return structuredClone(result);
  });
}
