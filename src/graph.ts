import { normalize } from './names.js';
import type { Dataset, Relationship, SemanticModel } from './types.js';

export interface Step {
  start: Dataset;
  end: Dataset;
  relationship: Relationship;
  left: string[];
  right: string[];
}
export interface Path {
  steps: Step[];
  ambiguous: boolean;
}
export class RelationshipGraph {
  private edges = new Map<Dataset, Step[]>();
  private cache = new Map<Dataset, Map<Dataset, Path | undefined>>();
  constructor(model: SemanticModel) {
    const datasets = new Map(model.datasets.map((d) => [normalize(d.name), d]));
    for (const d of model.datasets) this.edges.set(d, []);
    for (const r of model.relationships ?? []) {
      const from = datasets.get(normalize(r.from))!,
        to = datasets.get(normalize(r.to))!;
      if (from === to) continue;
      if (r.cardinality !== 'OneToMany')
        this.edges
          .get(from)!
          .push({ start: from, end: to, relationship: r, left: r.from_columns, right: r.to_columns });
      if (r.cardinality && r.cardinality !== 'ManyToOne')
        this.edges
          .get(to)!
          .push({ start: to, end: from, relationship: r, left: r.to_columns, right: r.from_columns });
    }
  }
  private search(start: Dataset, end: Dataset, exclude?: Step): Step[] | undefined {
    const queue = [start],
      previous = new Map<Dataset, Step>();
    for (const here of queue) {
      if (here === end) {
        const path: Step[] = [];
        for (let d = end; d !== start;) {
          const step = previous.get(d)!;
          path.push(step);
          d = step.start;
        }
        return path.reverse();
      }
      for (const step of this.edges.get(here) ?? []) {
        if (step === exclude || step.end === start || previous.has(step.end)) continue;
        previous.set(step.end, step);
        queue.push(step.end);
      }
    }
    return undefined;
  }
  path(start: Dataset, end: Dataset): Path | undefined {
    let paths = this.cache.get(start);
    if (!paths) {
      paths = new Map();
      this.cache.set(start, paths);
    }
    if (!paths.has(end)) {
      const steps = this.search(start, end);
      // Every alternative simple path omits at least one edge of the first path.
      paths.set(
        end,
        steps ? { steps, ambiguous: steps.some((step) => !!this.search(start, end, step)) } : undefined,
      );
    }
    return paths.get(end);
  }
}
