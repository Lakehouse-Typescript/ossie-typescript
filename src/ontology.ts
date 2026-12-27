import type {
  Concept,
  ConceptMapping,
  ConceptRelationship,
  LinkMapping,
  ObjectMapping,
  Ontology,
  ReferentMapping,
  SemanticModel,
} from './types.js';
import type { Report } from './validation.js';
import { lookup, tokenize } from './names.js';
import { parseExpression, references } from './expression.js';

const builtinValues = ['Boolean', 'Date', 'DateTime', 'Decimal', 'Float', 'Integer', 'String'];
const builtins: Concept[] = [
  { name: 'Any', type: 'EntityType' },
  ...builtinValues.map((name) => ({ name, type: 'ValueType' as const })),
];
export class OntologyIndex {
  private readonly entries: Map<string, Concept>;
  constructor(readonly ontology: Ontology) {
    this.entries = new Map([...builtins, ...ontology.concepts].map((c) => [c.name, c]));
  }
  concept(name: string) {
    return this.entries.get(name);
  }
  private *lineage(name: string): Iterable<Concept> {
    const pending = [name],
      seen = new Set<string>();
    while (pending.length) {
      const next = pending.pop()!,
        c = this.concept(next);
      if (!c || seen.has(next)) continue;
      seen.add(next);
      yield c;
      if (c.extends) for (let i = c.extends.length - 1; i >= 0; i--) pending.push(c.extends[i]!);
    }
    if (this.concept(name)?.type === 'EntityType' && !seen.has('Any')) yield this.concept('Any')!;
  }
  ancestors(name: string): Concept[] {
    return [...this.lineage(name)];
  }
  isSubtype(child: string, parent: string) {
    for (const c of this.lineage(child)) if (c.name === parent) return true;
    return false;
  }
  related(a: string, b: string) {
    return this.isSubtype(a, b) || this.isSubtype(b, a);
  }
  relationship(concept: string, name: string): ConceptRelationship | undefined {
    const dot = name.indexOf('.');
    if (dot >= 0) {
      const qualifier = name.slice(0, dot);
      if (!this.isSubtype(concept, qualifier)) return;
      concept = qualifier;
      name = name.slice(dot + 1);
    }
    for (const c of this.lineage(concept)) {
      const r = c.relationships?.find((r) => r.name === name);
      if (r) return r;
    }
    return undefined;
  }
  identifiers(concept: string): ConceptRelationship[] {
    for (const owner of this.lineage(concept))
      if (owner.identify_by?.length)
        return owner.identify_by.flatMap((name) => this.relationship(owner.name, name) ?? []);
    return [];
  }
  simple(name: string) {
    if (this.concept(name)?.type === 'ValueType') return true;
    const ids = this.identifiers(name),
      roles = ids[0]?.roles;
    return ids.length === 1 && roles?.length === 1 && this.concept(roles[0]!.concept)?.type === 'ValueType';
  }
  expandIri(iri: string): string {
    const pos = iri.indexOf(':');
    const prefix = iri.slice(0, pos);
    if (pos > 0 && this.ontology.prefixes && Object.hasOwn(this.ontology.prefixes, prefix))
      return this.ontology.prefixes[prefix] + iri.slice(pos + 1);
    return iri;
  }
}
export function checkOntology(doc: Ontology, report: Report) {
  const index = new OntologyIndex(doc);
  const seen = new Set<string>();
  let rules = 0;
  function ruleList(items: string[] | undefined, p: string) {
    items?.forEach((s, i) => {
      if (!s.trim()) report('E_RULE', p + '/' + i, 'Empty ontology rule');
      else rules++;
    });
  }
  function iri(value: string | undefined, p: string) {
    if (
      value &&
      (!/^(?:[a-z][\w+.-]*:\/\/|urn:|mailto:|tag:|doi:)/i.test(index.expandIri(value)) || /\s/.test(value))
    )
      report('E_IRI', p, 'Unresolved IRI or prefix ' + value);
  }
  for (const [prefix, value] of Object.entries(doc.prefixes ?? {})) iri(value, '/prefixes/' + prefix);
  ruleList(doc.requires, '/requires');
  doc.concepts.forEach((c, i) => {
    const p = '/concepts/' + i;
    if (seen.has(c.name)) report('E_DUPLICATE', p + '/name', 'Duplicate concept ' + c.name);
    seen.add(c.name);
    const builtin = builtins.find((b) => b.name === c.name);
    if (builtin && builtin.type !== c.type)
      report('E_CONCEPT_TYPE', p + '/type', c.name + ' is a ' + builtin.type);
    iri(c.iri, p + '/iri');
    ruleList(c.derived_by, p + '/derived_by');
    ruleList(c.requires, p + '/requires');
    c.extends?.forEach((name, j) => {
      const path = p + '/extends/' + j;
      if (!index.concept(name)) report('E_REFERENCE', path, 'Unknown concept ' + name);
      else if (index.concept(name)?.type !== c.type)
        report('E_CONCEPT_TYPE', path, 'Incompatible supertype ' + name);
      else if (index.isSubtype(name, c.name))
        report('E_CYCLE', path, 'Inheritance cycle involving ' + c.name + ' and ' + name);
    });
    if (c.type === 'ValueType') {
      if (!index.ancestors(c.name).some((a) => builtinValues.includes(a.name)))
        report('E_CONCEPT_TYPE', p, 'Value type ' + c.name + ' needs a built-in value ancestor');
      if (c.identify_by)
        report('E_IDENTIFIER', p + '/identify_by', 'Only entities have identifying relationships');
    }
    c.identify_by?.forEach((name, j) => {
      const r = index.relationship(c.name, name);
      if (!r || r.roles?.length !== 1)
        report(
          'E_IDENTIFIER',
          p + '/identify_by/' + j,
          'Expected a binary relationship on ' + c.name + ': ' + name,
        );
    });
    const relations = new Set<string>();
    c.relationships?.forEach((r, j) => {
      const path = p + '/relationships/' + j;
      if (relations.has(r.name)) report('E_DUPLICATE', path, 'Duplicate relationship ' + r.name);
      relations.add(r.name);
      iri(r.iri, path + '/iri');
      ruleList(r.derived_by, path + '/derived_by');
      ruleList(r.requires, path + '/requires');
      const names = new Set([c.name]);
      r.roles?.forEach((role, k) => {
        const name = role.name ?? role.concept;
        if (!index.concept(role.concept))
          report('E_REFERENCE', path + '/roles/' + k, 'Unknown concept ' + role.concept);
        if (names.has(name)) report('E_DUPLICATE', path + '/roles/' + k, 'Duplicate role ' + name);
        names.add(name);
      });
      if (r.multiplicity && (!r.roles?.length || (r.multiplicity === 'OneToOne' && r.roles.length !== 1)))
        report('E_ARITY', path, 'Role count conflicts with ' + r.multiplicity);
    });
  });
  if (rules) report('W_RULES', '', rules + ' ontology rules preserved as expressions');
}

export function checkMapping(
  mappings: ConceptMapping[],
  ontology: Ontology | undefined,
  model: SemanticModel | undefined,
  report: Report,
) {
  const index = ontology ? new OntologyIndex(ontology) : undefined;
  function relationship(owner: string | undefined, name: string, path: string) {
    if (!owner || !index) return;
    const r = index.relationship(owner, name);
    if (!r) report('E_REFERENCE', path, 'Unknown relationship ' + name + ' on ' + owner);
    return r;
  }
  function expression(sql: string, p: string) {
    try {
      const tokens = tokenize(sql);
      const where = tokens.find((t) => t.upper === 'WHERE');
      const parts = where ? [sql.slice(0, where.start), sql.slice(where.end)] : [sql];
      for (const s of parts) {
        const expr = parseExpression(s.replaceAll('==', '='));
        for (const ref of references(expr)) {
          const [owner, field] = ref.parts;
          if (model && (ref.parts.length !== 2 || !lookup(lookup(model.datasets, owner!)?.fields, field!)))
            report('E_REFERENCE', p, 'Unknown mapping field ' + ref.parts.join('.'));
        }
      }
    } catch (e) {
      report('E_EXPRESSION', p, e instanceof Error ? e.message : String(e));
    }
  }
  function object(node: ObjectMapping | ReferentMapping, expected: string | undefined, p: string) {
    const named = 'concept' in node ? node.concept : undefined;
    if (index && named && !index.concept(named)) report('E_REFERENCE', p, 'Unknown mapped concept ' + named);
    else if (index && named && expected && !index.related(named, expected))
      report('E_ROLE', p, named + ' does not play role ' + expected);
    const owner = named ?? expected;
    if (node.expression !== undefined) expression(node.expression, p + '/expression');
    if (owner && index) {
      if (!node.referent_mappings && !index.simple(owner))
        report('E_IDENTIFIER', p, 'Expected referent mappings for ' + owner);
      if (node.referent_mappings && index.concept(owner)?.type === 'ValueType')
        report('E_IDENTIFIER', p, 'Use a value expression for ' + owner);
    }
    node.referent_mappings?.forEach((child, i) => {
      const path = p + '/referent_mappings/' + i;
      const r = relationship(owner, child.relationship, path);
      if (r && r.roles?.length !== 1) report('E_ARITY', path, 'Expected a binary identifying relationship');
      object(child, r?.roles?.[0]?.concept, path);
    });
  }
  function link(node: LinkMapping, owner: string, p: string, level: number, prefix: string[]) {
    const r = node.relationship ? relationship(owner, node.relationship, p) : undefined;
    const tuple = r ? [owner, ...(r.roles?.map((role) => role.concept) ?? [])] : prefix;
    if (r && tuple.length !== level) report('E_ARITY', p, 'Expected a relationship of arity ' + level);
    else if (r && prefix.some((name, i) => !index?.related(name, tuple[i]!)))
      report('E_ROLE', p, 'Incompatible parent roles');
    object(node.object_mapping, level === 1 ? owner : tuple[level - 1], p + '/object_mapping');
    node.children?.forEach((child, i) => link(child, owner, p + '/children/' + i, level + 1, tuple));
  }
  mappings.forEach((cm, i) => {
    const p = '/concept_mappings/' + i;
    if (index && !index.concept(cm.concept)) report('E_REFERENCE', p, 'Unknown concept ' + cm.concept);
    cm.object_mappings?.forEach((item, j) => object(item, cm.concept, p + '/object_mappings/' + j));
    cm.link_mappings?.forEach((item, j) => link(item, cm.concept, p + '/link_mappings/' + j, 1, []));
  });
}
