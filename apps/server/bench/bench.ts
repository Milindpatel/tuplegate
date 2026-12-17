/**
 * Measures uncached checks against PostgreSQL. Usage:
 *   DATABASE_URL=postgres://... npm run bench
 * Creates and drops its own database.
 */
import { randomBytes } from 'node:crypto';
import { check, lookupResources, Schema, type SetRef } from '@tuplegate/core';
import pg from 'pg';
import { createPool, migrate } from '../src/db.js';
import { Repository } from '../src/repository.js';

const ADMIN_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const name = `tuplegate_bench_${randomBytes(4).toString('hex')}`;
const admin = new pg.Client({ connectionString: ADMIN_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${name}`);
const pool = createPool(Object.assign(new URL(ADMIN_URL), { pathname: `/${name}` }).toString());

// DROP DATABASE ... FORCE may end a connection the pool is still closing.
pool.on('error', () => undefined);

const USERS = 100_000;
const GROUPS = 1_000;
const FOLDERS = 10_000;
const DOCS = 300_000;

const schema = Schema.compile(`
  type user {}
  type group { relation member: user | group#member }
  type folder {
    relation parent: folder
    relation viewer: user | group#member
    permission view = viewer + parent->view
  }
  type doc {
    relation folder: folder
    relation editor: user
    relation banned: user
    permission view = (editor + folder->view) - banned
  }`);

async function measure(label: string, runs: number, run: () => Promise<unknown>) {
  for (let i = 0; i < 100; i++) await run();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.floor(q * runs)].toFixed(2).padStart(7);
  console.log(`${label.padEnd(44)} p50 ${at(0.5)} ms   p95 ${at(0.95)} ms   p99 ${at(0.99)} ms`);
}

try {
  await migrate(pool);
  await pool.query(`INSERT INTO stores (id, head_revision) VALUES ('bench', 1)`);
  const load = (select: string) =>
    pool.query(
      `INSERT INTO tuples (store_id, object_type, object_id, relation, subject_type, subject_id,
                           subject_relation, created_rev)
       SELECT 'bench', t.*, 1 FROM (${select}) t ON CONFLICT DO NOTHING`,
    );
  // One group holds every user. Folders form a binary tree about 13 levels deep.
  await load(
    `SELECT 'group', 'everyone', 'member', 'user', 'u' || i, '' FROM generate_series(1, ${USERS}) i`,
  );
  await load(
    `SELECT 'group', 'g' || (i % ${GROUPS}), 'member', 'user', 'u' || i, '' FROM generate_series(1, ${USERS}) i`,
  );
  await load(
    `SELECT 'folder', 'f' || i, 'parent', 'folder', 'f' || (i / 2), '' FROM generate_series(2, ${FOLDERS}) i`,
  );
  await load(
    `SELECT 'folder', 'f' || i, 'viewer', 'group', 'g' || (i % ${GROUPS}), 'member' FROM generate_series(2, ${FOLDERS}) i`,
  );
  await load(`SELECT 'folder', 'f1', 'viewer', 'group', 'everyone', 'member'`);
  await load(
    `SELECT 'doc', 'd' || i, 'folder', 'folder', 'f' || (1 + i % ${FOLDERS}), '' FROM generate_series(1, ${DOCS}) i`,
  );
  await load(
    `SELECT 'doc', 'd' || i, 'editor', 'user', 'u' || (1 + i % ${USERS}), '' FROM generate_series(1, ${DOCS}) i`,
  );
  await pool.query('ANALYZE tuples');
  const { rows } = await pool.query<{ n: number }>('SELECT count(*) AS n FROM tuples');
  console.log(`${rows[0].n.toLocaleString('en')} relationships\n`);

  const reader = new Repository(pool).reader('bench', 1);
  const pick = (n: number) => 1 + Math.floor(Math.random() * n);
  const doc = (i: number): SetRef => ({ type: 'doc', id: `d${i}`, relation: 'view' });
  const user = (id: string) => ({ type: 'user', id });

  await measure('check: direct member of a 100k-user group', 1000, () =>
    check(
      schema,
      reader,
      { type: 'group', id: 'everyone', relation: 'member' },
      user(`u${pick(USERS)}`),
    ),
  );
  await measure('check: document editor', 1000, () => {
    const i = pick(DOCS);
    return check(schema, reader, doc(i), user(`u${1 + (i % USERS)}`));
  });
  await measure('check: denied, whole folder chain searched', 1000, () =>
    check(schema, reader, doc(pick(DOCS)), user('stranger')),
  );
  await measure('lookup: groups a user belongs to', 200, () =>
    lookupResources(schema, reader, 'group', 'member', user(`u${pick(USERS)}`)),
  );
} finally {
  await pool.end();
  await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.end();
}
