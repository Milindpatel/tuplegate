import type { Expr } from './parser.js';
import type { Match, RelationshipReader } from './reader.js';
import { formatSet, type ObjectRef, type SetRef, type SubjectRef } from './refs.js';
import { forEachLeaf, type Schema } from './schema.js';

export interface Limits {
  /** Maximum distinct object#relation sets one request may visit. */
  maxNodes: number;
  /** Maximum sequential read rounds, which bounds nesting depth and latency. */
  maxWaves: number;
}

export const DEFAULT_LIMITS: Limits = { maxNodes: 10_000, maxWaves: 50 };

export class LimitExceededError extends Error {
  override name = 'LimitExceededError';
}

export class UnknownRelationError extends Error {
  override name = 'UnknownRelationError';
}

export interface GraphNode {
  key: string;
  ref: SetRef;
  stratum: number;
  /** False until its relationships are loaded; its value is unknown up to that point. */
  expanded: boolean;
  /** Plain subjects found directly on a relation, already narrowed by the read's match. */
  direct: SubjectRef[];
  /** Keys of the subject sets granted on a relation. */
  subsets: string[];
  /** Set for permissions. */
  expr?: Expr;
  /** For permissions: objects linked through each tupleset relation. */
  linked: Map<string, ObjectRef[]>;
}

/**
 * The part of the permission graph reachable from some roots, loaded breadth-first.
 *
 * Each wave loads the whole frontier in at most two batched reads, so the number of round trips
 * follows nesting depth and not graph size. Nodes are deduplicated by key, so diamonds and
 * cycles cost nothing extra.
 */
export class PermissionGraph {
  readonly nodes = new Map<string, GraphNode>();
  waves = 0;
  private frontier: GraphNode[] = [];

  constructor(
    private readonly schema: Schema,
    private readonly reader: RelationshipReader,
    private readonly match: Match,
    private readonly limits: Limits,
  ) {}

  get complete(): boolean {
    return this.frontier.length === 0;
  }

  addRoot(ref: SetRef): GraphNode {
    const node = this.visit(ref);
    if (!node) throw new UnknownRelationError(`"${ref.type}" has no relation "${ref.relation}"`);
    return node;
  }

  async expandAll(): Promise<void> {
    while (!this.complete) await this.expandWave();
  }

  async expandWave(): Promise<void> {
    if (++this.waves > this.limits.maxWaves) {
      throw new LimitExceededError(
        `permission graph is deeper than ${this.limits.maxWaves} levels`,
      );
    }
    // References on the same object need no I/O. visit() appends them to this same frontier, so
    // the loop picks them up and they are loaded in the current wave.
    const wave = this.frontier;
    const relations: SetRef[] = [];
    const tuplesets = new Map<string, SetRef>();
    for (const node of wave) {
      if (!node.expr) {
        relations.push(node.ref);
        continue;
      }
      forEachLeaf(node.expr, (leaf) => {
        if (leaf.kind === 'ref') this.visit({ ...node.ref, relation: leaf.name });
        else {
          const key = { ...node.ref, relation: leaf.tupleset };
          tuplesets.set(formatSet(key), key);
        }
      });
    }
    this.frontier = [];

    const [granted, links] = await Promise.all([
      relations.length ? this.reader.forward(relations, this.match) : [],
      tuplesets.size ? this.reader.forward([...tuplesets.values()], { kind: 'objects' }) : [],
    ]);

    for (const { object, relation, subject } of granted) {
      const node = this.nodes.get(formatSet({ ...object, relation }))!;
      if (!subject.relation) node.direct.push(subject);
      else {
        const child = this.visit(subject as SetRef);
        if (child) node.subsets.push(child.key);
      }
    }

    const linked = new Map<string, ObjectRef[]>();
    for (const { object, relation, subject } of links) {
      const key = formatSet({ ...object, relation });
      const list = linked.get(key);
      if (list) list.push(subject);
      else linked.set(key, [subject]);
    }
    for (const node of wave) {
      node.expanded = true;
      if (!node.expr) continue;
      forEachLeaf(node.expr, (leaf) => {
        if (leaf.kind !== 'arrow') return;
        const objects = linked.get(formatSet({ ...node.ref, relation: leaf.tupleset })) ?? [];
        node.linked.set(leaf.tupleset, objects);
        for (const o of objects) this.visit({ type: o.type, id: o.id, relation: leaf.target });
      });
    }
  }

  private visit(ref: SetRef): GraphNode | undefined {
    const key = formatSet(ref);
    const existing = this.nodes.get(key);
    if (existing) return existing;
    const member = this.schema.member(ref.type, ref.relation);
    if (!member) return undefined;
    if (this.nodes.size >= this.limits.maxNodes) {
      throw new LimitExceededError(`request visits more than ${this.limits.maxNodes} sets`);
    }
    const node: GraphNode = {
      key,
      ref: { type: ref.type, id: ref.id, relation: ref.relation },
      stratum: member.stratum,
      expanded: false,
      direct: [],
      subsets: [],
      expr: member.def.kind === 'permission' ? member.def.expr : undefined,
      linked: new Map(),
    };
    this.nodes.set(key, node);
    this.frontier.push(node);
    return node;
  }
}

/** The value domain a graph is solved over. `union` must be monotone for the solver to stop. */
export interface Algebra<V> {
  empty: V;
  /** Value of a node whose relationships are not loaded yet. */
  unknown: V;
  /** What the node holds by itself, before anything it refers to is considered. */
  direct(node: GraphNode): V;
  union(a: V, b: V): V;
  intersect(a: V, b: V): V;
  subtract(a: V, b: V): V;
  equals(a: V, b: V): boolean;
}

export function evaluate<V>(
  expr: Expr,
  node: GraphNode,
  algebra: Algebra<V>,
  valueOf: (key: string) => V,
): V {
  switch (expr.kind) {
    case 'ref':
      return valueOf(formatSet({ ...node.ref, relation: expr.name }));
    case 'arrow':
      return (node.linked.get(expr.tupleset) ?? []).reduce(
        (acc, o) =>
          algebra.union(acc, valueOf(formatSet({ type: o.type, id: o.id, relation: expr.target }))),
        algebra.empty,
      );
    default: {
      const left = evaluate(expr.left, node, algebra, valueOf);
      const right = evaluate(expr.right, node, algebra, valueOf);
      if (expr.kind === 'union') return algebra.union(left, right);
      if (expr.kind === 'intersection') return algebra.intersect(left, right);
      return algebra.subtract(left, right);
    }
  }
}

/**
 * Solves the graph as a system of set equations: the least fixpoint, one stratum at a time.
 * Whatever an exclusion subtracts is in a lower stratum and is already final when it is read.
 */
export function solve<V>(graph: PermissionGraph, algebra: Algebra<V>): Map<string, V> {
  const values = new Map<string, V>();
  const strata = new Map<number, GraphNode[]>();
  for (const node of graph.nodes.values()) {
    values.set(node.key, node.expanded ? algebra.empty : algebra.unknown);
    if (!node.expanded) continue;
    const layer = strata.get(node.stratum);
    if (layer) layer.push(node);
    else strata.set(node.stratum, [node]);
  }
  const valueOf = (key: string) => values.get(key) ?? algebra.empty;

  for (const stratum of [...strata.keys()].sort((a, b) => a - b)) {
    // Reversed discovery order puts dependencies first, so acyclic graphs settle in one pass.
    const layer = strata.get(stratum)!.reverse();
    for (let changed = true; changed;) {
      changed = false;
      for (const node of layer) {
        const granted = node.expr
          ? evaluate(node.expr, node, algebra, valueOf)
          : node.subsets.reduce((acc, k) => algebra.union(acc, valueOf(k)), algebra.empty);
        const value = algebra.union(algebra.direct(node), granted);
        if (algebra.equals(valueOf(node.key), value)) continue;
        values.set(node.key, value);
        changed = true;
      }
    }
  }
  return values;
}
