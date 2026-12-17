import { describe, expect, it } from 'vitest';
import { parseRelationship, parseSubject, Schema, SchemaError } from '../src/index.js';

const diagnose = (source: string) => {
  try {
    Schema.compile(source);
  } catch (error) {
    if (error instanceof SchemaError) return error.diagnostics;
    throw error;
  }
  return [];
};

describe('schema language', () => {
  it('reports the position of a syntax error', () => {
    expect(diagnose('type user {}\ntype doc { relation owner user }')).toEqual([
      { line: 2, column: 27, message: 'expected ":" but found "user"' },
    ]);
  });

  it('refuses to guess precedence between different operators', () => {
    const doc = (expr: string) =>
      `type user {} type doc { relation a: user relation b: user relation c: user permission p = ${expr} }`;
    expect(diagnose(doc('a + b - c'))[0].message).toMatch(/cannot mix/);
    expect(diagnose(doc('(a + b) - c'))).toEqual([]);
    expect(diagnose(doc('a + b + c'))).toEqual([]);
  });

  it('collects every semantic problem in one pass', () => {
    const messages = diagnose(`
      type user {}
      type doc {
        relation parent: folder
        relation viewer: user | user:*
        permission view = viewer + editor
        permission edit = viewer->view
      }`).map((d) => d.message);
    expect(messages).toEqual([
      'unknown type "folder"',
      'type "doc" has no relation or permission "editor"',
      '"viewer" must only allow plain objects to be used with ->',
    ]);
  });

  it('rejects recursion through an exclusion, including across types', () => {
    expect(
      diagnose('type user {} type d { relation r: user permission p = r - p }')[0].message,
    ).toMatch(/through an exclusion/);
    expect(
      diagnose(`
        type user {}
        type folder { relation parent: folder relation viewer: user
                      permission view = viewer - hidden
                      permission hidden = parent->view }`)[0].message,
    ).toMatch(/through an exclusion/);
  });

  it('allows recursion that does not pass through an exclusion', () => {
    expect(
      diagnose(`type user {}
        type folder { relation parent: folder relation viewer: user relation banned: user
                      permission raw = viewer + parent->raw
                      permission view = raw - banned }`),
    ).toEqual([]);
  });

  it('explains why a relationship is not allowed', () => {
    const schema = Schema.compile(
      'type user {} type doc { relation viewer: user | user:* permission view = viewer }',
    );
    const reason = (text: string) => schema.rejectionReason(parseRelationship(text));
    expect(reason('doc:1#viewer@user:ann')).toBeUndefined();
    expect(reason('doc:1#viewer@user:*')).toBeUndefined();
    expect(reason('doc:1#viewer@doc:2')).toMatch(/does not allow doc \(allowed: user, user:\*\)/);
    expect(reason('doc:1#view@user:ann')).toMatch(/is a permission/);
  });
});

describe('reference syntax', () => {
  it('parses emails as ids and rejects malformed subjects', () => {
    expect(parseRelationship('doc:a/b#viewer@user:ann@example.com')).toEqual({
      object: { type: 'doc', id: 'a/b' },
      relation: 'viewer',
      subject: { type: 'user', id: 'ann@example.com' },
    });
    expect(() => parseSubject('user:*#member')).toThrow();
    expect(() => parseRelationship('doc:1@user:ann')).toThrow();
    expect(() => parseRelationship('doc:*#viewer@user:ann')).toThrow();
  });
});
