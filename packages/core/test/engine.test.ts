import { describe, expect, it } from 'vitest';
import {
  check,
  explain,
  LimitExceededError,
  lookupResources,
  lookupSubjects,
  MemoryReader,
  parseRelationship,
  parseSet,
  parseSubject,
  Schema,
  UnknownRelationError,
  type RelationshipReader,
  type TraceNode,
} from '../src/index.js';

const schema = Schema.compile(`
  type user {}
  type group { relation member: user | group#member }
  type folder {
    relation parent: folder
    relation viewer: user | user:* | group#member
    permission view = viewer + parent->view
  }
  type document {
    relation folder: folder
    relation editor: user | group#member
    relation banned: user | group#member
    permission edit = editor - banned
    permission view = (edit + folder->view) - banned
  }`);

const reader = (...lines: string[]) => new MemoryReader(lines.map(parseRelationship));
const can = async (r: RelationshipReader, target: string, subject: string) =>
  (await check(schema, r, parseSet(target), parseSubject(subject))).allowed;

describe('check', () => {
  it('follows groups, folder inheritance and bans', async () => {
    const r = reader(
      'group:eng#member@user:ann',
      'group:all#member@group:eng#member',
      'folder:root#viewer@group:all#member',
      'folder:specs#parent@folder:root',
      'document:rfc#folder@folder:specs',
      'document:rfc#banned@user:bob',
      'group:eng#member@user:bob',
    );
    expect(await can(r, 'document:rfc#view', 'user:ann')).toBe(true);
    expect(await can(r, 'document:rfc#view', 'user:bob')).toBe(false);
    expect(await can(r, 'document:rfc#edit', 'user:ann')).toBe(false);
    expect(await can(r, 'document:rfc#view', 'group:eng#member')).toBe(true);
  });

  it('terminates on cyclic groups and still finds members beyond the cycle', async () => {
    const r = reader(
      'group:a#member@group:b#member',
      'group:b#member@group:a#member',
      'group:b#member@group:c#member',
      'group:c#member@user:ann',
    );
    expect(await can(r, 'group:a#member', 'user:ann')).toBe(true);
    expect(await can(r, 'group:a#member', 'user:bob')).toBe(false);
  });

  it('loads a 2^20-path lattice in one round trip per level', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) {
      for (const from of ['l', 'r']) {
        for (const to of ['l', 'r']) {
          lines.push(`group:${from}${i}#member@group:${to}${i + 1}#member`);
        }
      }
    }
    const { allowed, stats } = await check(
      schema,
      reader(...lines),
      parseSet('group:l0#member'),
      parseSubject('user:ann'),
    );
    expect(allowed).toBe(false);
    expect(stats).toEqual({ waves: 21, nodes: 41 });
  });

  it('stops reading as soon as the answer is proven', async () => {
    const lines = ['group:g0#member@user:ann'];
    for (let i = 0; i < 30; i++) lines.push(`group:g${i}#member@group:g${i + 1}#member`);
    const { allowed, stats } = await check(
      schema,
      reader(...lines),
      parseSet('group:g0#member'),
      parseSubject('user:ann'),
    );
    expect(allowed).toBe(true);
    expect(stats.waves).toBe(1);
  });

  it('fails loudly on limits and unknown names instead of answering "no"', async () => {
    const r = reader('group:a#member@group:b#member', 'group:b#member@group:c#member');
    const run = (target: string, limits?: { maxNodes: number; maxWaves: number }) =>
      check(schema, r, parseSet(target), parseSubject('user:ann'), limits);
    await expect(run('group:a#member', { maxNodes: 2, maxWaves: 50 })).rejects.toThrow(
      LimitExceededError,
    );
    await expect(run('group:a#member', { maxNodes: 50, maxWaves: 2 })).rejects.toThrow(
      LimitExceededError,
    );
    await expect(run('group:a#owner')).rejects.toThrow(UnknownRelationError);
  });
});

describe('lookups', () => {
  const r = reader(
    'folder:public#viewer@user:*',
    'document:a#folder@folder:public',
    'document:a#banned@user:bob',
    'document:b#editor@user:bob',
    'document:c#editor@user:ann',
  );

  it('returns "everyone except" for wildcards under an exclusion', async () => {
    expect(await lookupSubjects(schema, r, parseSet('document:a#view'), 'user')).toEqual({
      everyone: true,
      ids: new Set(['bob']),
    });
  });

  it('finds resources through wildcards and drops excluded candidates', async () => {
    const find = (s: string) => lookupResources(schema, r, 'document', 'view', parseSubject(s));
    expect(await find('user:ann')).toEqual(['a', 'c']);
    expect(await find('user:bob')).toEqual(['b']);
  });
});

describe('lookup pruning', () => {
  it('ignores relationships that cannot lead to the requested relation', async () => {
    const lines = ['group:eng#member@user:ann'];
    for (let i = 0; i < 50; i++) lines.push(`folder:f${i}#viewer@group:eng#member`);
    const limits = { maxNodes: 5, maxWaves: 10 };
    const find = (type: string, relation: string) =>
      lookupResources(schema, reader(...lines), type, relation, parseSubject('user:ann'), limits);
    expect(await find('group', 'member')).toEqual(['eng']);
    await expect(find('folder', 'view')).rejects.toThrow(LimitExceededError);
  });
});

describe('explain', () => {
  it('shows which branch granted access and which one took it away', async () => {
    const r = reader('document:x#editor@user:bob', 'document:x#banned@user:bob');
    const { allowed, trace } = await explain(
      schema,
      r,
      parseSet('document:x#view'),
      parseSubject('user:bob'),
    );
    expect(allowed).toBe(false);
    const flat: TraceNode[] = [];
    const walk = (n: TraceNode) => (flat.push(n), n.children.forEach(walk));
    walk(trace);
    const result = (label: string) => flat.find((n) => n.label === label)?.allowed;
    expect(result('document:x#editor')).toBe(true);
    expect(result('document:x#banned')).toBe(true);
    expect(result('document:x#edit')).toBe(false);
  });
});
