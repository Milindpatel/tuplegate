import {
  DEFAULT_LIMITS,
  evaluate,
  PermissionGraph,
  solve,
  UnknownRelationError,
  type Algebra,
  type GraphNode,
  type Limits,
} from './graph.js';
import type { Expr } from './parser.js';
import type { Match, RelationshipReader } from './reader.js';
import { formatSet, formatSubject, type SetRef, type SubjectRef } from './refs.js';
import type { Schema } from './schema.js';

export interface EvaluationStats {
  waves: number;
  nodes: number;
}

export interface CheckResult {
  allowed: boolean;
  stats: EvaluationStats;
}

export interface TraceNode {
  label: string;
  kind: 'relation' | 'permission' | 'arrow' | 'union' | 'intersection' | 'exclusion' | 'subject';
  allowed: boolean;
  note?: string;
  children: TraceNode[];
}

/**
 * Three-valued truth as an interval: `lo` is "already proven", `hi` is "not yet ruled out".
 * A check can stop as soon as the two agree at the root, usually long before the graph is loaded.
 */
interface Bounds {
  lo: boolean;
  hi: boolean;
}

function boundsAlgebra(subject: SubjectRef): Algebra<Bounds> {
  const subjectKey = subject.relation ? formatSubject(subject) : undefined;
  return {
    empty: { lo: false, hi: false },
    unknown: { lo: false, hi: true },
    direct: (node) => {
      const found = node.direct.length > 0 || node.key === subjectKey;
      return { lo: found, hi: found };
    },
    union: (a, b) => ({ lo: a.lo || b.lo, hi: a.hi || b.hi }),
    intersect: (a, b) => ({ lo: a.lo && b.lo, hi: a.hi && b.hi }),
    subtract: (a, b) => ({ lo: a.lo && !b.hi, hi: a.hi && !b.lo }),
    equals: (a, b) => a.lo === b.lo && a.hi === b.hi,
  };
}

function matchFor(schema: Schema, subject: SubjectRef): Match {
  if (!schema.hasType(subject.type)) {
    throw new UnknownRelationError(`unknown subject type "${subject.type}"`);
  }
  if (subject.relation && !schema.member(subject.type, subject.relation)) {
    throw new UnknownRelationError(`"${subject.type}" has no relation "${subject.relation}"`);
  }
  // A subject set never equals a plain subject, so for one only the subject sets are of interest.
  // No stored id is empty, which makes this match nothing else.
  return { kind: 'subject', type: subject.type, id: subject.relation ? '' : subject.id };
}

/** Checks one subject against many sets on a shared graph. */
export async function checkMany(
  schema: Schema,
  reader: RelationshipReader,
  subject: SubjectRef,
  targets: SetRef[],
  limits: Limits = DEFAULT_LIMITS,
): Promise<{ allowed: boolean[]; stats: EvaluationStats }> {
  const graph = new PermissionGraph(schema, reader, matchFor(schema, subject), limits);
  const roots = targets.map((t) => graph.addRoot(t).key);
  const algebra = boundsAlgebra(subject);
  let values = new Map<string, Bounds>();
  const undecided = () => roots.some((key) => values.get(key)!.lo !== values.get(key)!.hi);

  while (!graph.complete) {
    await graph.expandWave();
    values = solve(graph, algebra);
    if (!undecided()) break;
  }
  return {
    allowed: roots.map((key) => values.get(key)!.lo),
    stats: { waves: graph.waves, nodes: graph.nodes.size },
  };
}

export async function check(
  schema: Schema,
  reader: RelationshipReader,
  target: SetRef,
  subject: SubjectRef,
  limits: Limits = DEFAULT_LIMITS,
): Promise<CheckResult> {
  const { allowed, stats } = await checkMany(schema, reader, subject, [target], limits);
  return { allowed: allowed[0], stats };
}

const MAX_TRACE_CHILDREN = 50;

/** Like {@link check}, but loads the full graph and returns the derivation as a tree. */
export async function explain(
  schema: Schema,
  reader: RelationshipReader,
  target: SetRef,
  subject: SubjectRef,
  limits: Limits = DEFAULT_LIMITS,
): Promise<CheckResult & { trace: TraceNode }> {
  const graph = new PermissionGraph(schema, reader, matchFor(schema, subject), limits);
  const root = graph.addRoot(target);
  await graph.expandAll();
  const algebra = boundsAlgebra(subject);
  const values = solve(graph, algebra);
  const valueOf = (key: string) => values.get(key) ?? algebra.empty;
  const shown = new Set<string>();

  const capped = <T>(
    items: T[],
    render: (item: T) => TraceNode,
  ): Pick<TraceNode, 'children' | 'note'> => ({
    children: items.slice(0, MAX_TRACE_CHILDREN).map(render),
    note:
      items.length > MAX_TRACE_CHILDREN
        ? `${items.length - MAX_TRACE_CHILDREN} more not shown`
        : undefined,
  });

  const renderKey = (key: string): TraceNode => {
    const node = graph.nodes.get(key)!;
    const base = {
      label: key,
      kind: node.expr ? ('permission' as const) : ('relation' as const),
      allowed: valueOf(key).lo,
    };
    if (shown.has(key)) return { ...base, note: 'expanded elsewhere in this trace', children: [] };
    shown.add(key);
    const subjects: TraceNode[] = node.direct.map((s) => ({
      label: formatSubject(s),
      kind: 'subject',
      allowed: true,
      children: [],
    }));
    if (key === formatSubject(subject)) {
      subjects.push({
        label: key,
        kind: 'subject',
        allowed: true,
        note: 'is the subject',
        children: [],
      });
    }
    if (node.expr) return { ...base, children: [...subjects, renderExpr(node.expr, node)] };
    const { children, note } = capped(node.subsets, renderKey);
    return { ...base, note, children: [...subjects, ...children] };
  };

  const renderExpr = (expr: Expr, node: GraphNode): TraceNode => {
    const allowed = evaluate(expr, node, algebra, valueOf).lo;
    if (expr.kind === 'ref') return renderKey(formatSet({ ...node.ref, relation: expr.name }));
    if (expr.kind === 'arrow') {
      const keys = (node.linked.get(expr.tupleset) ?? [])
        .map((o) => formatSet({ type: o.type, id: o.id, relation: expr.target }))
        .filter((key) => graph.nodes.has(key));
      return {
        label: `${expr.tupleset}->${expr.target}`,
        kind: 'arrow',
        allowed,
        ...capped(keys, renderKey),
      };
    }
    const label = { union: 'any of', intersection: 'all of', exclusion: 'first but not second' };
    return {
      label: label[expr.kind],
      kind: expr.kind,
      allowed,
      children: [renderExpr(expr.left, node), renderExpr(expr.right, node)],
    };
  };

  return {
    allowed: valueOf(root.key).lo,
    stats: { waves: graph.waves, nodes: graph.nodes.size },
    trace: renderKey(root.key),
  };
}
