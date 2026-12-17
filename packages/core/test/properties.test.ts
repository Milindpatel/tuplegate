import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  check,
  explain,
  formatSet,
  lookupResources,
  lookupSubjects,
  MemoryReader,
  Schema,
  type Relationship,
  type SetRef,
  type SubjectRef,
} from '../src/index.js';
import type { Expr } from '../src/parser.js';

/**
 * Every query is compared with a deliberately naive oracle: depth-first proof search with no
 * memoisation, no batching and no shared code with the engine. The schema packs in mutual
 * recursion, wildcards, nested exclusions and permissions used as subject sets.
 */
const schema = Schema.compile(`
  type user {}
  type group {
    relation admin: user | group#member
    relation member: user | user:* | group#member | group#staff
    permission staff = member & admin
  }
  type node {
    relation parent: node | group
    relation viewer: user | user:* | group#staff | node#raw
    relation blocked: user | user:* | group#member
    relation exempt: user | group#admin
    permission raw = viewer + parent->raw + parent->member
    permission open = raw - blocked
    permission strict = (raw & parent->raw) - (blocked - exempt)
    permission member = open + parent->strict
  }`);

const USERS = ['u0', 'u1', 'u2'];
const IDS = ['0', '1', '2'];

const subjectsOf = new Map<string, fc.Arbitrary<SubjectRef>>();
const relations = schema.types.flatMap((t) =>
  t.members.flatMap((def) => (def.kind === 'relation' ? [{ type: t.name, def }] : [])),
);
for (const { type, def } of relations) {
  const options = def.subjects.map((s): fc.Arbitrary<SubjectRef> => {
    if (s.wildcard) return fc.constant({ type: s.type, id: '*' });
    const ids = fc.constantFrom(...(s.type === 'user' ? USERS : IDS));
    return ids.map((id) => ({ type: s.type, id, ...(s.relation && { relation: s.relation }) }));
  });
  subjectsOf.set(`${type}#${def.name}`, fc.oneof(...options));
}

const relationship: fc.Arbitrary<Relationship> = fc
  .constantFrom(...relations)
  .chain(({ type, def }) =>
    fc.record({
      object: fc.constantFrom(...IDS).map((id) => ({ type, id })),
      relation: fc.constant(def.name),
      subject: subjectsOf.get(`${type}#${def.name}`)!,
    }),
  );
const world = fc.array(relationship, { maxLength: 14 });

function oracle(rels: Relationship[], target: SetRef, subject: SubjectRef): boolean {
  const holds = (set: SetRef, path: string[]): boolean => {
    const key = formatSet(set);
    if (subject.relation && key === formatSet(subject as SetRef)) return true;
    if (path.includes(key)) return false;
    const def = schema.member(set.type, set.relation)?.def;
    if (!def) return false;
    const next = [...path, key];
    const rows = (relation: string) =>
      rels.filter(
        (r) => r.object.type === set.type && r.object.id === set.id && r.relation === relation,
      );
    if (def.kind === 'relation') {
      return rows(def.name).some(({ subject: s }) =>
        s.relation
          ? holds(s as SetRef, next)
          : !subject.relation && s.type === subject.type && (s.id === subject.id || s.id === '*'),
      );
    }
    const evalExpr = (e: Expr): boolean => {
      if (e.kind === 'ref') return holds({ ...set, relation: e.name }, next);
      if (e.kind === 'arrow') {
        return rows(e.tupleset).some((r) => holds({ ...r.subject, relation: e.target }, next));
      }
      if (e.kind === 'union') return evalExpr(e.left) || evalExpr(e.right);
      if (e.kind === 'intersection') return evalExpr(e.left) && evalExpr(e.right);
      return evalExpr(e.left) && !evalExpr(e.right);
    };
    return evalExpr(def.expr);
  };
  return holds(target, []);
}

const sets: SetRef[] = schema.types.flatMap((t) =>
  t.members.flatMap((m) => IDS.map((id) => ({ type: t.name, id, relation: m.name }))),
);
const subjects: SubjectRef[] = [
  ...[...USERS, 'stranger'].map((id) => ({ type: 'user', id })),
  { type: 'group', id: '0', relation: 'member' },
  { type: 'node', id: '1', relation: 'raw' },
];
const anySet = fc.constantFrom(...sets);
const anySubject = fc.constantFrom(...subjects);
const runs = { numRuns: 1500 };

describe('engine agrees with a naive oracle', () => {
  it('check and explain', async () => {
    await fc.assert(
      fc.asyncProperty(world, anySet, anySubject, async (rels, target, subject) => {
        const expected = oracle(rels, target, subject);
        const reader = new MemoryReader(rels);
        expect((await check(schema, reader, target, subject)).allowed).toBe(expected);
        const explained = await explain(schema, reader, target, subject);
        expect(explained.allowed).toBe(expected);
        expect(explained.trace.allowed).toBe(expected);
      }),
      runs,
    );
  });

  it('lookupResources', async () => {
    await fc.assert(
      fc.asyncProperty(world, anySet, anySubject, async (rels, { type, relation }, subject) => {
        const found = await lookupResources(
          schema,
          new MemoryReader(rels),
          type,
          relation,
          subject,
        );
        expect(found).toEqual(IDS.filter((id) => oracle(rels, { type, id, relation }, subject)));
      }),
      runs,
    );
  });

  it('lookupSubjects', async () => {
    await fc.assert(
      fc.asyncProperty(world, anySet, async (rels, target) => {
        const set = await lookupSubjects(schema, new MemoryReader(rels), target, 'user');
        for (const id of [...USERS, 'stranger']) {
          expect(set.everyone !== set.ids.has(id)).toBe(oracle(rels, target, { type: 'user', id }));
        }
      }),
      runs,
    );
  });
});
