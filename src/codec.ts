import { parseDocument as yamlDocument, stringify, type ScalarTag } from 'yaml';
import { assertDocument, type ValidationOptions } from './validation.js';
import {
  type Json,
  type SemanticModel,
  type OssieDocument,
  type LegacyDocument,
  type Ontology,
  type MappingDocument,
  OssieError,
} from './types.js';

export type Format = 'json' | 'yaml';
export interface ParseOptions extends ValidationOptions {
  format?: Format;
}
// Give each merge directive a distinct key. A quoted "<<" is ordinary user data.
const mergeKey: ScalarTag = {
  tag: 'tag:yaml.org,2002:merge',
  default: 'key',
  test: /^<<$/,
  resolve: () => Symbol(),
};
export function decode(text: string, format?: Format): unknown {
  const input = text.replace(/^\uFEFF/, '');
  try {
    // Use the YAML CST for duplicate keys in both encodings, and JSON.parse for JSON lexical rules.
    const json = format === 'json' || (!format && /^\s*\{\s*"/.test(input));
    const jsonValue: unknown = json ? JSON.parse(input) : undefined;
    const doc = yamlDocument(input, {
      uniqueKeys: true,
      version: '1.2',
      customTags: [mergeKey],
      stringKeys: false,
      strict: true,
      prettyErrors: true,
    });
    const problem = doc.errors[0] ?? doc.warnings[0];
    if (problem) throw problem;
    let count = 0;
    function tree(v: unknown, depth: number): Json {
      if (depth > 128 || ++count > 1000000) throw new Error('Document exceeds nesting or size limit');
      if (v instanceof Map) {
        const entries: [string, Json][] = [];
        const inherited: [string, Json][] = [];
        for (const [k, value] of v) {
          if (typeof k === 'symbol') {
            // Later directives win, while the first map in a merge list takes priority.
            const sources = Array.isArray(value) ? value.toReversed() : [value];
            for (const source of sources) {
              if (!(source instanceof Map)) throw new Error('Expected a map in a YAML merge');
              const fields = tree(source, depth + 1) as Record<string, Json>;
              for (const entry of Object.entries(fields)) inherited.push(entry);
            }
            continue;
          }
          if (typeof k !== 'string') throw new Error('Object keys must be strings');
          entries.push([k, tree(value, depth + 1)]);
        }
        return Object.fromEntries(inherited.length ? inherited.concat(entries) : entries);
      }
      if (Array.isArray(v)) return v.map((item) => tree(item, depth + 1));
      if (
        v === null ||
        typeof v === 'boolean' ||
        typeof v === 'string' ||
        (typeof v === 'number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)))
      )
        return v;
      throw new Error('Use JSON values with finite numbers and safe integers');
    }
    const parsed = tree(doc.toJS({ mapAsMap: true, maxAliasCount: 100 }), 0);
    return json ? jsonValue : parsed;
  } catch (e) {
    throw new OssieError('E_PARSE', e instanceof Error ? e.message : String(e));
  }
}
export function parseDocument(text: string, options: ParseOptions = {}): OssieDocument {
  const data = decode(text, options.format);
  assertDocument(data, options);
  return data;
}
export function parseModel(text: string, options: Pick<ParseOptions, 'format'> = {}): SemanticModel {
  return parseDocument(text, { ...options, kind: 'model' }) as SemanticModel;
}
export function parseLegacy(text: string): LegacyDocument {
  return parseDocument(text, { kind: 'legacy' }) as LegacyDocument;
}
export function parseOntology(text: string): Ontology {
  return parseDocument(text, { kind: 'ontology' }) as Ontology;
}
export function parseMapping(
  text: string,
  options: Pick<ValidationOptions, 'model' | 'ontology'> = {},
): MappingDocument {
  return parseDocument(text, { ...options, kind: 'mapping' }) as MappingDocument;
}
export function serializeDocument(document: OssieDocument, format: Format = 'yaml'): string {
  assertDocument(document);
  return format === 'json'
    ? JSON.stringify(document, null, 2) + '\n'
    : stringify(document, { aliasDuplicateObjects: false, lineWidth: 0, customTags: [mergeKey] });
}
