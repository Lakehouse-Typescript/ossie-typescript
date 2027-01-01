export const VERSION = '0.3.0.dev0' as const;
export const LEGACY_VERSION = '0.1.1' as const;
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type AIContext =
  | string
  | {
      instructions?: string;
      synonyms?: string[];
      examples?: string[];
      [key: string]: Json | undefined;
    };
export interface NonportableExtension {
  vendor_name: string;
  data: Record<string, Json>;
}
export interface DialectExpression {
  dialect: string;
  expression: string;
}
export type Expression =
  | { sql: string; nonportable_dialects?: DialectExpression[] }
  | { sql?: never; nonportable_dialects: DialectExpression[] };
export type DataType =
  | 'String'
  | 'Integer'
  | 'Decimal'
  | 'Float'
  | 'Boolean'
  | 'Date'
  | 'Time'
  | 'DateTime'
  | 'DateTimeTz'
  | 'Opaque';
export type Cardinality = 'ManyToOne' | 'OneToMany' | 'OneToOne';
export interface TableSource {
  kind: 'table';
  identifier: string[];
}
export type Source = string | TableSource;
interface Named {
  name: string;
  ai_context?: AIContext;
  nonportable_extensions?: NonportableExtension[];
}
interface Member extends Named {
  expression: Expression;
  description?: string;
  display_name?: string;
  datatype?: DataType;
}
interface Display {
  hidden?: boolean;
  group_labels?: string[];
}
export interface Field extends Member {
  dimension?: { is_time?: boolean };
  label?: string;
  extended_metadata?: Display & {
    default_aggregation?:
      'sum' | 'avg' | 'min' | 'max' | 'count' | 'count_distinct' | 'median' | 'stddev' | 'variance' | 'none';
    default_time_granularity?: 'day' | 'week' | 'month' | 'quarter' | 'year' | 'auto';
  };
}
export interface Metric extends Member {
  extended_metadata?: Display & { desired_direction?: 'higher_is_better' | 'lower_is_better' | 'neutral' };
}
export interface Dataset extends Named {
  source: Source;
  description?: string;
  primary_key?: string[];
  unique_keys?: string[][];
  fields?: Field[];
  metrics?: Metric[];
}
export interface Relationship extends Named {
  from: string;
  to: string;
  from_columns: string[];
  to_columns: string[];
  cardinality?: Cardinality;
}
export interface SemanticModel extends Named {
  version: typeof VERSION;
  description?: string;
  datasets: Dataset[];
  relationships?: Relationship[];
  metrics?: Metric[];
}
export type LegacyDialect = 'ANSI_SQL' | 'SNOWFLAKE' | 'MDX' | 'TABLEAU' | 'DATABRICKS' | 'MAQL';
export type LegacyVendor = 'COMMON' | 'SNOWFLAKE' | 'SALESFORCE' | 'DBT' | 'DATABRICKS' | 'GOODDATA';
interface LegacyNamed extends Omit<Named, 'nonportable_extensions'> {
  custom_extensions?: { vendor_name: LegacyVendor; data: string }[];
}
export interface LegacyMetric extends LegacyNamed {
  description?: string;
  expression: { dialects: { dialect: LegacyDialect; expression: string }[] };
}
export interface LegacyField extends LegacyMetric {
  dimension?: { is_time?: boolean };
  label?: string;
}
export interface LegacyDataset extends LegacyNamed {
  source: string;
  description?: string;
  primary_key?: string[];
  unique_keys?: string[][];
  fields?: LegacyField[];
}
export interface LegacyRelationship
  extends LegacyNamed, Pick<Relationship, 'from' | 'to' | 'from_columns' | 'to_columns'> {}
export interface LegacyModel extends LegacyNamed {
  description?: string;
  datasets: LegacyDataset[];
  relationships?: LegacyRelationship[];
  metrics?: LegacyMetric[];
}
export interface LegacyDocument {
  version: typeof LEGACY_VERSION;
  dialects?: LegacyDialect[];
  vendors?: LegacyVendor[];
  semantic_model: LegacyModel[];
}

interface OntologyItem {
  name: string;
  description?: string;
  requires?: string[];
  annotations?: Record<string, Json>;
}
export interface Role {
  concept: string;
  name?: string;
  annotations?: Record<string, Json>;
}
export interface ConceptRelationship extends OntologyItem {
  iri?: string;
  roles?: Role[];
  multiplicity?: 'OneToOne' | 'ManyToOne';
  derived_by?: string[];
  verbalizes: string[];
}
export interface Concept extends OntologyItem {
  type: 'EntityType' | 'ValueType';
  iri?: string;
  extends?: string[];
  derived_by?: string[];
  identify_by?: string[];
  relationships?: ConceptRelationship[];
}
export interface Ontology extends OntologyItem {
  version: typeof VERSION;
  concepts: Concept[];
  ai_context?: AIContext;
  prefixes?: Record<string, string>;
  ontology_mappings?: {
    name?: string;
    description?: string;
    semantic_model: SemanticModel;
    concept_mappings: ConceptMapping[];
  }[];
}
export interface DocumentReference {
  name: string;
  iri?: string;
}
export type ReferentMapping = { relationship: string } & MappingValue;
export type MappingValue =
  | { expression: string; referent_mappings?: ReferentMapping[] }
  | { expression?: string; referent_mappings: ReferentMapping[] };
export type ObjectMapping = { concept?: string } & MappingValue;
export interface LinkMapping {
  relationship?: string;
  object_mapping: ObjectMapping;
  children?: LinkMapping[];
}
export type ConceptMapping = { concept: string } & (
  | { object_mappings: ObjectMapping[]; link_mappings?: LinkMapping[] }
  | { object_mappings?: ObjectMapping[]; link_mappings: LinkMapping[] }
);
export interface MappingDocument {
  version: typeof VERSION;
  name: string;
  description?: string;
  ontology_ref: DocumentReference;
  semantic_model_ref: DocumentReference;
  concept_mappings: ConceptMapping[];
  nonportable_extensions?: NonportableExtension[];
}
export type OssieDocument = SemanticModel | LegacyDocument | Ontology | MappingDocument;
export type DocumentKind = 'model' | 'legacy' | 'ontology' | 'mapping';
export interface Diagnostic {
  code: string;
  path: string;
  message: string;
  severity: 'error' | 'warning';
  offset?: number;
}
export interface ValidationResult {
  valid: boolean;
  diagnostics: Diagnostic[];
}
export class OssieError extends Error {
  override name = 'OssieError';
  constructor(
    readonly code: string,
    message: string,
    readonly diagnostics: Diagnostic[] = [],
  ) {
    super(message);
  }
}
export function isTimeDimension(field: Field): boolean {
  return (
    field.dimension?.is_time ?? ['Date', 'DateTime', 'DateTimeTz', 'Time'].includes(field.datatype ?? '')
  );
}
export function expressionFor(expression: Expression, dialect = 'OSSIE_SQL_2026'): string | undefined {
  if (dialect.toUpperCase() === 'OSSIE_SQL_2026') return expression.sql;
  return expression.nonportable_dialects?.find((d) => d.dialect.toUpperCase() === dialect.toUpperCase())
    ?.expression;
}
