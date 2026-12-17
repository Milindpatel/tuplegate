import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createServer, type RunningServer } from '../src/server.js';

const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const database = `tuplegate_test_${randomBytes(6).toString('hex')}`;
const databaseUrl = Object.assign(new URL(ADMIN_URL), { pathname: `/${database}` }).toString();

const SCHEMA = `
  type user {}
  type group { relation member: user | group#member }
  type doc {
    relation viewer: user | user:* | group#member
    relation banned: user
    permission view = viewer - banned
  }`;

const keys = {
  reader: 'reader-secret-0001',
  writer: 'writer-secret-0001',
  admin: 'admin-secret-00001',
};

const config = (overrides: Record<string, string> = {}) =>
  loadConfig({
    DATABASE_URL: databaseUrl,
    LOG_LEVEL: 'silent',
    TUPLEGATE_API_KEYS: `r:reader:${keys.reader},w:writer:${keys.writer},a:admin:${keys.admin}`,
    TUPLEGATE_TOKEN_SECRET: 'test-token-secret-123',
    TUPLEGATE_STALENESS_MS: '30000',
    ...overrides,
  });

let admin: pg.Client;
let db: pg.Client;
let server: RunningServer;
let other: RunningServer;
let store: string;
let storeCount = 0;

async function call(
  path: string,
  body?: object,
  { method = 'POST', key = keys.admin, on = server } = {},
) {
  const response = await on.app.inject({
    method: method as 'POST',
    url: path,
    headers: { authorization: `Bearer ${key}` },
    ...(body && { payload: body }),
  });
  return { status: response.statusCode, body: response.json() };
}

const inStore = (path: string, body?: object, options?: Parameters<typeof call>[2]) =>
  call(`/v1/stores/${store}/${path}`, body, options);

const write = (...updates: string[]) =>
  inStore('relationships/write', {
    updates: updates.map((u) =>
      u.startsWith('!')
        ? { op: 'delete', relationship: u.slice(1) }
        : { op: 'touch', relationship: u },
    ),
  });

const check = (subject: string, consistency?: object, on = server) =>
  inStore('check', { target: 'doc:a#view', subject, consistency }, { on });

beforeAll(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  // Two instances starting together also exercise the migration lock.
  [server, other] = await Promise.all([createServer(config()), createServer(config())]);
  db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
});

afterAll(async () => {
  await Promise.all([server?.stop(), other?.stop(), db?.end()]);
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin.end();
});

beforeEach(async () => {
  store = `store-${storeCount++}`;
  await call('/v1/stores', { id: store });
  await inStore('schema', { source: SCHEMA }, { method: 'PUT' });
});

describe('access control on the API itself', () => {
  it('requires a key with a sufficient role', async () => {
    expect((await call('/v1/stores', undefined, { method: 'GET', key: 'nope' })).status).toBe(401);
    const update = { updates: [{ op: 'touch', relationship: 'doc:a#viewer@user:ann' }] };
    const as = (key: string) => inStore('relationships/write', update, { key });
    expect((await as(keys.reader)).status).toBe(403);
    expect((await as(keys.writer)).status).toBe(200);
    const schema = { source: SCHEMA };
    const put = await inStore('schema', schema, { method: 'PUT', key: keys.writer });
    expect(put.status).toBe(403);
  });
});

describe('consistency', () => {
  it('sees a write from another instance when given its token', async () => {
    expect((await check('user:ann')).body.allowed).toBe(false);
    // `server` now has a view of the head cached for 30 seconds.
    const { body } = await inStore(
      'relationships/write',
      { updates: [{ op: 'touch', relationship: 'doc:a#viewer@user:ann' }] },
      { on: other },
    );
    const stale = await check('user:ann');
    expect(stale.body).toMatchObject({ allowed: false, cached: true });
    const fresh = await check('user:ann', { mode: 'at_least', token: body.token });
    expect(fresh.body.allowed).toBe(true);
  });

  it('never applies an old permission to new content (the "new enemy" problem)', async () => {
    await write('doc:a#viewer@user:eve');
    expect((await check('user:eve', { mode: 'fully_consistent' })).body.allowed).toBe(true);
    const { body } = await write('!doc:a#viewer@user:eve');
    const after = await check('user:eve', { mode: 'at_least', token: body.token });
    expect(after.body.allowed).toBe(false);
  });

  it('answers questions about the past, under the schema of the time', async () => {
    const before = (await write('doc:a#viewer@user:ann')).body.token;
    await write('!doc:a#viewer@user:ann');
    await inStore(
      'schema',
      { source: SCHEMA.replace('permission view = viewer - banned', '') },
      { method: 'PUT' },
    );
    const past = await check('user:ann', { mode: 'exact', token: before });
    expect(past.body).toMatchObject({ allowed: true, token: before });
    expect((await check('user:ann', { mode: 'fully_consistent' })).status).toBe(400);
  });

  it('rejects forged tokens and tokens from another store', async () => {
    const { body } = await write('doc:a#viewer@user:ann');
    const forged = `zz.${body.token.split('.')[1]}`;
    expect((await check('user:ann', { mode: 'exact', token: forged })).status).toBe(400);
    await call('/v1/stores', { id: `${store}-b` });
    const elsewhere = await call(`/v1/stores/${store}-b/check`, {
      target: 'doc:a#view',
      subject: 'user:ann',
      consistency: { mode: 'exact', token: body.token },
    });
    expect(elsewhere.status).toBe(400);
  });
});

describe('writes', () => {
  it('validates against the schema and applies all or nothing', async () => {
    const bad = await write('doc:a#viewer@user:ann', 'doc:a#view@user:ann', 'doc:a#banned@user:*');
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toHaveLength(2);
    expect((await check('user:ann', { mode: 'fully_consistent' })).body.allowed).toBe(false);
  });

  it('does not spend a revision when nothing changes', async () => {
    const first = await write('doc:a#viewer@user:ann');
    expect((await write('doc:a#viewer@user:ann')).body.token).toBe(first.body.token);
    expect((await write('!doc:a#viewer@user:zed')).body.token).toBe(first.body.token);
  });

  it('lets exactly one of many concurrent conditional writes win', async () => {
    const claim = (n: number) =>
      inStore(
        'relationships/write',
        {
          updates: [{ op: 'create', relationship: `doc:a#viewer@user:u${n}` }],
          preconditions: [
            { filter: { objectType: 'doc', objectId: 'a', relation: 'viewer' }, expect: 'absent' },
          ],
        },
        { on: n % 2 ? server : other },
      );
    const results = await Promise.all(Array.from({ length: 12 }, (_, n) => claim(n)));
    expect(results.map((r) => r.status).sort()).toEqual([200, ...Array(11).fill(409)]);
  });

  it('refuses a schema that would orphan stored relationships', async () => {
    await write('doc:a#viewer@group:eng#member', 'doc:b#viewer@group:eng#member');
    const source = SCHEMA.replace('user | user:* | group#member', 'user | user:*');
    const refused = await inStore('schema', { source }, { method: 'PUT' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual([
      { reason: expect.stringContaining('does not allow group#member'), relationships: 2 },
    ]);
    await write('!doc:a#viewer@group:eng#member', '!doc:b#viewer@group:eng#member');
    expect((await inStore('schema', { source }, { method: 'PUT' })).status).toBe(200);
  });

  it('reports schema errors with positions', async () => {
    const { status, body } = await inStore('schema', { source: 'type a { b }' }, { method: 'PUT' });
    expect(status).toBe(400);
    expect(body.error.details[0]).toMatchObject({ line: 1, column: 10 });
  });
});

describe('queries', () => {
  const latest = { consistency: { mode: 'fully_consistent' } };

  it('evaluates checks, batches, lookups and traces over SQL', async () => {
    await write(
      'group:eng#member@user:ann',
      'group:all#member@group:eng#member',
      'doc:a#viewer@group:all#member',
      'doc:b#viewer@user:*',
      'doc:b#banned@user:bob',
    );
    const batch = await inStore('check/batch', {
      subject: 'user:ann',
      targets: ['doc:a#view', 'doc:b#view', 'doc:c#view'],
      ...latest,
    });
    expect(batch.body.allowed).toEqual([true, true, false]);

    const resources = { type: 'doc', relation: 'view', ...latest };
    const forAnn = await inStore('lookup/resources', { ...resources, subject: 'user:ann' });
    expect(forAnn.body.ids).toEqual(['a', 'b']);
    const page = await inStore('lookup/resources', { ...resources, subject: 'user:ann', limit: 1 });
    expect(page.body).toMatchObject({ ids: ['a'], more: true });
    const forBob = await inStore('lookup/resources', { ...resources, subject: 'user:bob' });
    expect(forBob.body.ids).toEqual([]);

    const who = (target: string) => inStore('lookup/subjects', { target, type: 'user', ...latest });
    expect((await who('doc:a#view')).body).toMatchObject({ everyone: false, ids: ['ann'] });
    expect((await who('doc:b#view')).body).toMatchObject({ everyone: true, except: ['bob'] });

    const explained = await inStore('explain', {
      target: 'doc:a#view',
      subject: 'user:ann',
      ...latest,
    });
    expect(explained.body).toMatchObject({ allowed: true, stats: { waves: 3 } });
  });

  it('pages through one snapshot even while data changes', async () => {
    await write(...['a', 'b', 'c', 'd', 'e'].map((id) => `doc:${id}#viewer@user:ann`));
    const filter = { objectType: 'doc' };
    const first = await inStore('relationships/query', { filter, limit: 2, ...latest });
    await write('!doc:c#viewer@user:ann', 'doc:bb#viewer@user:ann');
    const rest = await inStore('relationships/query', {
      filter,
      limit: 10,
      cursor: first.body.cursor,
    });
    expect([...first.body.relationships, ...rest.body.relationships]).toEqual(
      ['a', 'b', 'c', 'd', 'e'].map((id) => `doc:${id}#viewer@user:ann`),
    );
  });
});

describe('watch', () => {
  async function open(since: string) {
    if (!server.app.server.listening) await server.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = server.app.server.address() as AddressInfo;
    const abort = new AbortController();
    const response = await fetch(
      `http://127.0.0.1:${port}/v1/stores/${store}/watch?since=${since}`,
      { headers: { authorization: `Bearer ${keys.reader}` }, signal: abort.signal },
    );
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    return {
      status: response.status,
      close: () => abort.abort(),
      async events(count: number) {
        const found: { token: string; changes: { op: string; relationship: string }[] }[] = [];
        while (found.length < count) {
          const end = buffer.indexOf('\n\n');
          if (end < 0) {
            buffer += (await reader.read()).value ?? '';
            continue;
          }
          const data = /^data: (.*)$/m.exec(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
          if (data) found.push(JSON.parse(data[1]));
        }
        return found;
      },
    };
  }

  it('replays history, then follows writes made through any instance', async () => {
    const start = (await write('doc:a#viewer@user:ann')).body.token;
    await write('!doc:a#viewer@user:ann', 'doc:b#viewer@user:ann');
    const stream = await open(start);
    const [replayed] = await stream.events(1);
    expect(replayed.changes).toHaveLength(2);
    expect(replayed.changes).toContainEqual({
      op: 'removed',
      relationship: 'doc:a#viewer@user:ann',
    });

    await inStore(
      'relationships/write',
      { updates: [{ op: 'touch', relationship: 'doc:c#viewer@user:ann' }] },
      { on: other },
    );
    const [live] = await stream.events(1);
    expect(live.changes).toEqual([{ op: 'added', relationship: 'doc:c#viewer@user:ann' }]);
    stream.close();
  });

  it('delivers every revision once and in order under concurrent writers', async () => {
    const start = (await write('doc:a#viewer@user:ann')).body.token;
    const stream = await open(start);
    const names = Array.from({ length: 40 }, (_, i) => `doc:n${i}#viewer@user:ann`);
    const collected = stream.events(names.length);
    await Promise.all(names.map((n) => write(n)));
    const events = await collected;
    const seen = events.flatMap((e) => e.changes.map((c) => c.relationship));
    expect(seen.sort()).toEqual([...names].sort());
    const revisions = events.map((e) => Number.parseInt(e.token, 36));
    expect(revisions).toEqual(names.map((_, i) => revisions[0] + i));
    stream.close();
  });
});

describe('losing the database connection', () => {
  it('re-subscribes to changes after its LISTEN connection is killed', async () => {
    const listeners = async () => {
      const { rows } = await db.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND query LIKE 'LISTEN%' ORDER BY pid`,
      );
      return rows.map((r) => r.pid);
    };
    const before = await listeners();
    expect(before).toHaveLength(2);
    await db.query('SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) pid', [before]);
    await expect
      .poll(async () => (await listeners()).filter((pid) => !before.includes(pid)).length, {
        timeout: 10_000,
      })
      .toBe(2);
    expect((await write('doc:a#viewer@user:ann')).status).toBe(200);
  });
});

describe('garbage collection', () => {
  it('drops expired history, refuses to read it, and leaves current answers alone', async () => {
    const old = (await write('doc:a#viewer@user:ann', 'doc:a#viewer@user:bob')).body.token;
    await write('!doc:a#viewer@user:ann');
    await db.query(
      `UPDATE revisions SET created_at = now() - interval '2 days' WHERE store_id = $1`,
      [store],
    );
    expect(await server.repository.collectGarbage(86_400)).toBe(1);

    expect((await check('user:ann', { mode: 'exact', token: old })).status).toBe(410);
    expect((await inStore(`watch?since=${old}`, undefined, { method: 'GET' })).status).toBe(410);
    const now = { mode: 'fully_consistent' };
    expect((await check('user:ann', now)).body.allowed).toBe(false);
    expect((await check('user:bob', now)).body.allowed).toBe(true);
  });
});
