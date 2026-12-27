import { parseExpression, references } from './expression.js';
import { display, lookup, unquote } from './names.js';
import { assertModel } from './validation.js';
import {
  isTimeDimension,
  type NonportableExtension,
  type Dataset,
  type Field,
  type Metric,
  type SemanticModel,
} from './types.js';

export interface MemberInfo {
  kind: 'field' | 'metric';
  reference: string;
  label: string;
  hidden: boolean;
  timeDimension: boolean;
  portable: boolean;
  dialects: string[];
  dependencies: string[];
}
export interface ModelReport {
  name: string;
  members: MemberInfo[];
  extensionVendors: Record<string, number>;
  portableMembers: number;
  totalMembers: number;
}
/** Direct dependencies are qualified member references or physical source columns. */
export function inspectModel(model: SemanticModel): ModelReport {
  assertModel(model);
  const members: MemberInfo[] = [];
  const vendors = new Map<string, number>();
  function count(owner: { nonportable_extensions?: NonportableExtension[] }) {
    for (const { vendor_name } of owner.nonportable_extensions ?? [])
      vendors.set(vendor_name, (vendors.get(vendor_name) ?? 0) + 1);
  }
  function member(kind: MemberInfo['kind'], item: Metric | Field, d?: Dataset) {
    count(item);
    const { expression } = item;
    const ref = (d ? display(d.name) + '.' : '') + display(item.name);
    const deps = expression.sql
      ? references(parseExpression(expression.sql)).map(({ parts }) => {
          const last = parts.at(-1)!;
          if (d && (kind === 'field' || parts.length === 2)) return 'source.' + display(unquote(last));
          const dataset = d ?? lookup(model.datasets, parts[0]!)!;
          const member = lookup(dataset.fields, last) ?? lookup(dataset.metrics, last)!;
          return display(dataset.name) + '.' + display(member.name);
        })
      : [];
    members.push({
      kind,
      reference: ref,
      label: item.display_name ?? item.name,
      hidden: item.extended_metadata?.hidden ?? false,
      timeDimension: kind === 'field' && isTimeDimension(item as Field),
      portable: !!expression.sql,
      dialects: [...new Set(expression.nonportable_dialects?.map((e) => e.dialect))],
      dependencies: [...new Set(deps)],
    });
  }
  count(model);
  for (const d of model.datasets) {
    count(d);
    for (const f of d.fields ?? []) member('field', f, d);
    for (const m of d.metrics ?? []) member('metric', m, d);
  }
  for (const r of model.relationships ?? []) count(r);
  for (const m of model.metrics ?? []) member('metric', m);
  return {
    name: model.name,
    members,
    extensionVendors: Object.fromEntries(vendors),
    portableMembers: members.filter((m) => m.portable).length,
    totalMembers: members.length,
  };
}
