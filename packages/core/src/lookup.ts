import { checkMany } from './check.js';
import {
  DEFAULT_LIMITS,
  LimitExceededError,
  PermissionGraph,
  solve,
  UnknownRelationError,
  type Algebra,
  type Limits,
} from './graph.js';
import type { RelationshipReader } from './reader.js';
import { formatSet, formatSubject, WILDCARD, type SetRef, type SubjectRef } from './refs.js';
import type { Schema } from './schema.js';

/** Either exactly `ids`, or (with `everyone`) every subject of the type except `ids`. */
export interface SubjectSet {
  everyone: boolean;
  ids: ReadonlySet<string>;
}

const NOBODY: SubjectSet = { everyone: false, ids: new Set() };

const complement = (a: SubjectSet): SubjectSet => ({ everyone: !a.everyone, ids: a.ids });

function union(a: SubjectSet, b: SubjectSet): SubjectSet {
  if (a.everyone && b.everyone) {
    return { everyone: true, ids: new Set([...a.ids].filter((id) => b.ids.has(id))) };
  }
  if (a.everyone)
    return { everyone: true, ids: new Set([...a.ids].filter((id) => !b.ids.has(id))) };
  if (b.everyone) return union(b, a);
  if (!a.ids.size) return b;
  if (!b.ids.size) return a;
  return { everyone: false, ids: new Set([...a.ids, ...b.ids]) };
}

const intersect = (a: SubjectSet, b: SubjectSet) => complement(union(complement(a), complement(b)));

const subjectSets: Algebra<SubjectSet> = {
  empty: NOBODY,
  unknown: NOBODY,
  direct: (node) => {
    const ids = node.direct.map((s) => s.id);
    return ids.includes(WILDCARD)
      ? { everyone: true, ids: new Set() }
      : { everyone: false, ids: new Set(ids) };
  },
  union,
  intersect,
  subtract: (a, b) => intersect(a, complement(b)),
  equals: (a, b) =>
    a.everyone === b.everyone &&
    a.ids.size === b.ids.size &&
    [...a.ids].every((id) => b.ids.has(id)),
};

/**
 * Answers "which subjects of this type are in the set?", wildcards and exclusions included.
 * Complements are representable, so "everyone except bob" comes back exactly.
 */
export async function lookupSubjects(
  schema: Schema,
  reader: RelationshipReader,
  target: SetRef,
  subjectType: string,
  limits: Limits = DEFAULT_LIMITS,
): Promise<SubjectSet> {
  if (!schema.hasType(subjectType)) {
    throw new UnknownRelationError(`unknown subject type "${subjectType}"`);
  }
  const graph = new PermissionGraph(schema, reader, { kind: 'type', type: subjectType }, limits);
  const root = graph.addRoot(target);
  await graph.expandAll();
  return solve(graph, subjectSets).get(root.key) ?? NOBODY;
}

/**
 * Answers "which objects of this type can the subject reach?" by walking relationships backwards
 * from the subject. Objects reached only through unions are certain. Those that passed under an
 * intersection or exclusion are candidates, confirmed together by one shared forward check.
 */
export async function lookupResources(
  schema: Schema,
  reader: RelationshipReader,
  resourceType: string,
  relation: string,
  subject: SubjectRef,
  limits: Limits = DEFAULT_LIMITS,
): Promise<string[]> {
  if (!schema.member(resourceType, relation)) {
    throw new UnknownRelationError(`"${resourceType}" has no relation "${relation}"`);
  }
  if (!schema.hasType(subject.type)) {
    throw new UnknownRelationError(`unknown subject type "${subject.type}"`);
  }

  const relevant = schema.contributors(resourceType, relation);
  const reached = new Map<string, { ref: SetRef; definite: boolean }>();
  let frontier: { ref: SetRef; definite: boolean }[] = [];
  const reach = (ref: SetRef, definite: boolean) => {
    if (!relevant.has(`${ref.type}#${ref.relation}`)) return;
    const key = formatSet(ref);
    const known = reached.get(key);
    // Revisit a candidate when a certain path to it turns up, so certainty propagates.
    if (known && (known.definite || !definite)) return;
    if (!known && reached.size >= limits.maxNodes) {
      throw new LimitExceededError(`lookup visits more than ${limits.maxNodes} sets`);
    }
    const entry = { ref, definite };
    reached.set(key, entry);
    frontier.push(entry);
  };

  if (subject.relation) {
    reach(subject as SetRef, true);
  } else {
    const aliases = [subject];
    if (subject.id !== WILDCARD) aliases.push({ type: subject.type, id: WILDCARD });
    for (const rel of await reader.reverse(aliases)) {
      reach({ ...rel.object, relation: rel.relation }, true);
    }
  }

  for (let wave = 0; frontier.length; wave++) {
    if (wave >= limits.maxWaves) {
      throw new LimitExceededError(`permission graph is deeper than ${limits.maxWaves} levels`);
    }
    const current = frontier;
    frontier = [];
    const reads = new Map<string, SubjectRef>();
    const onRelationship = new Map<string, ((object: SetRef) => void)[]>();
    const follow = (from: SubjectRef, handler: (object: SetRef) => void) => {
      const key = formatSubject(from);
      reads.set(key, from);
      onRelationship.set(key, [...(onRelationship.get(key) ?? []), handler]);
    };

    for (let i = 0; i < current.length; i++) {
      const { ref, definite } = current[i];
      follow(ref, (object) => reach(object, definite));
      // Only edges into relevant permissions are worth a read.
      for (const edge of schema.reverseEdges(ref.type, ref.relation)) {
        if (!relevant.has(`${edge.objectType}#${edge.permission}`)) continue;
        const certain = definite && edge.definite;
        if (!edge.tupleset) {
          reach({ ...ref, relation: edge.permission }, certain);
          continue;
        }
        follow({ type: ref.type, id: ref.id }, (object) => {
          if (object.type === edge.objectType && object.relation === edge.tupleset) {
            reach({ ...object, relation: edge.permission }, certain);
          }
        });
      }
      // Same-object permissions found above need no I/O of their own, so finish them this wave.
      current.push(...frontier.splice(0));
    }

    for (const rel of await reader.reverse([...reads.values()])) {
      const object = { ...rel.object, relation: rel.relation };
      for (const handler of onRelationship.get(formatSubject(rel.subject)) ?? []) handler(object);
    }
  }

  const matches = [...reached.values()].filter(
    ({ ref }) => ref.type === resourceType && ref.relation === relation,
  );
  const found = matches.filter((m) => m.definite).map((m) => m.ref.id);
  const candidates = matches.filter((m) => !m.definite).map((m) => m.ref);
  if (candidates.length) {
    const { allowed } = await checkMany(schema, reader, subject, candidates, limits);
    candidates.forEach((ref, i) => allowed[i] && found.push(ref.id));
  }
  return found.sort();
}
