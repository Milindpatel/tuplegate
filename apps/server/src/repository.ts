import {
  formatRelationship,
  Schema,
  type Match,
  type Relationship,
  type RelationshipReader,
  type SetRef,
  type SubjectRef,
} from '@tuplegate/core';
import type pg from 'pg';
import { LIVE, transaction } from './db.js';
import { badRequest, conflict, notFound } from './errors.js';

export const CHANGE_CHANNEL = 'tuplegate_changes';

export interface Filter {
  objectType: string;
  objectId?: string;
  relation?: string;
  subjectType?: string;
  subjectId?: string;
  subjectRelation?: string;
}

export interface Update {
  op: 'touch' | 'create' | 'delete';
  relationship: Relationship;
}

export interface Precondition {
  filter: Filter;
  expect: 'exists' | 'absent';
}

export interface Revision {
  revision: number;
  at: Date;
  schemaChanged: boolean;
  changes: { op: 'added' | 'removed'; relationship: string }[];
}

interface TupleRow {
  object_type: string;
  object_id: string;
  relation: string;
  subject_type: string;
  subject_id: string;
  subject_relation: string;
}

type Queryable = Pick<pg.Pool, 'query'>;

const COLUMNS = `t.object_type, t.object_id, t.relation, t.subject_type, t.subject_id, t.subject_relation`;
const VISIBLE = `t.store_id = $1 AND t.created_rev <= $2 AND t.deleted_rev > $2`;

const toRelationship = (row: TupleRow): Relationship => ({
  object: { type: row.object_type, id: row.object_id },
  relation: row.relation,
  subject: {
    type: row.subject_type,
    id: row.subject_id,
    ...(row.subject_relation && { relation: row.subject_relation }),
  },
});

const columnsOf = (rels: Relationship[]) => [
  rels.map((r) => r.object.type),
  rels.map((r) => r.object.id),
  rels.map((r) => r.relation),
  rels.map((r) => r.subject.type),
  rels.map((r) => r.subject.id),
  rels.map((r) => r.subject.relation ?? ''),
];

/** Reads one store at one revision. Rows are versioned, so no transaction is needed. */
export class SnapshotReader implements RelationshipReader {
  constructor(
    private readonly db: Queryable,
    private readonly storeId: string,
    private readonly revision: number,
  ) {}

  async forward(keys: SetRef[], match: Match): Promise<Relationship[]> {
    const params: unknown[] = [
      this.storeId,
      this.revision,
      keys.map((k) => k.type),
      keys.map((k) => k.id),
      keys.map((k) => k.relation),
    ];
    const select = (condition: string) => `
      SELECT ${COLUMNS}
      FROM unnest($3::text[], $4::text[], $5::text[]) AS k(type, id, relation)
      JOIN tuples t ON t.object_type = k.type AND t.object_id = k.id AND t.relation = k.relation
      WHERE ${VISIBLE} AND ${condition}`;

    const plain = `t.subject_relation = ''`;
    const branches: string[] = [];
    if (match.kind === 'objects') {
      branches.push(plain);
    } else {
      params.push(match.type);
      const ofType = `${plain} AND t.subject_type = $6`;
      if (match.kind === 'type') {
        branches.push(ofType);
      } else {
        // Two equality branches, not `subject_id = ANY(...)`: the planner underestimates large
        // groups and would apply ANY as a filter over every member instead of an index seek.
        params.push(match.id);
        branches.push(`${ofType} AND t.subject_id = $7`, `${ofType} AND t.subject_id = '*'`);
      }
      branches.push(`t.subject_relation <> ''`);
    }
    // UNION, not UNION ALL: asking about `user:*` itself makes the two equality branches overlap.
    const text = branches.map(select).join(' UNION ');
    const { rows } = await this.db.query<TupleRow>({ name: `forward_${match.kind}`, text }, params);
    return rows.map(toRelationship);
  }

  async reverse(subjects: SubjectRef[]): Promise<Relationship[]> {
    const { rows } = await this.db.query<TupleRow>(
      {
        name: 'reverse',
        text: `
          SELECT ${COLUMNS}
          FROM unnest($3::text[], $4::text[], $5::text[]) AS k(type, id, relation)
          JOIN tuples t ON t.subject_type = k.type AND t.subject_id = k.id
            AND t.subject_relation = k.relation
          WHERE ${VISIBLE}`,
      },
      [
        this.storeId,
        this.revision,
        subjects.map((s) => s.type),
        subjects.map((s) => s.id),
        subjects.map((s) => s.relation ?? ''),
      ],
    );
    return rows.map(toRelationship);
  }
}

function filterSql(filter: Filter, params: unknown[]): string {
  const columns: [string, string | undefined][] = [
    ['object_type', filter.objectType],
    ['object_id', filter.objectId],
    ['relation', filter.relation],
    ['subject_type', filter.subjectType],
    ['subject_id', filter.subjectId],
    ['subject_relation', filter.subjectRelation],
  ];
  return columns
    .filter(([, value]) => value !== undefined)
    .map(([column, value]) => `t.${column} = $${params.push(value)}`)
    .join(' AND ');
}

export class Repository {
  constructor(private readonly pool: pg.Pool) {}

  reader(storeId: string, revision: number): SnapshotReader {
    return new SnapshotReader(this.pool, storeId, revision);
  }

  async createStore(id: string): Promise<void> {
    const { rowCount } = await this.pool.query(
      'INSERT INTO stores (id) VALUES ($1) ON CONFLICT DO NOTHING',
      [id],
    );
    if (!rowCount) throw conflict('already_exists', `store "${id}" already exists`);
  }

  async listStores(): Promise<{ id: string; revision: number; createdAt: Date }[]> {
    const { rows } = await this.pool.query(
      `SELECT id, head_revision AS revision, created_at AS "createdAt" FROM stores ORDER BY id`,
    );
    return rows;
  }

  async bounds(storeId: string): Promise<{ head: number; floor: number }> {
    const { rows } = await this.pool.query<{ head: number; floor: number }>(
      'SELECT head_revision AS head, gc_floor AS floor FROM stores WHERE id = $1',
      [storeId],
    );
    if (!rows[0]) throw notFound(`store "${storeId}" does not exist`);
    return rows[0];
  }

  async schemaSource(storeId: string, revision: number, db: Queryable = this.pool) {
    const { rows } = await db.query<{ revision: number; source: string }>(
      `SELECT revision, source FROM schemas WHERE store_id = $1 AND revision <= $2
       ORDER BY revision DESC LIMIT 1`,
      [storeId, revision],
    );
    return rows[0];
  }

  /**
   * Runs a write while holding the store's row lock. Writers to a store are serialised, so
   * revisions commit in order: once revision N is visible, so is everything before it.
   * `work` returns whether it changed anything; if not, no revision is spent.
   */
  private async commit(
    storeId: string,
    work: (client: pg.PoolClient, head: number, next: number) => Promise<boolean>,
  ): Promise<number> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<{ head: number }>(
        'SELECT head_revision AS head FROM stores WHERE id = $1 FOR UPDATE',
        [storeId],
      );
      if (!rows[0]) throw notFound(`store "${storeId}" does not exist`);
      const head = rows[0].head;
      const next = head + 1;
      if (!(await work(client, head, next))) return head;
      await client.query('UPDATE stores SET head_revision = $2 WHERE id = $1', [storeId, next]);
      await client.query('INSERT INTO revisions (store_id, revision) VALUES ($1, $2)', [
        storeId,
        next,
      ]);
      await client.query('SELECT pg_notify($1, $2)', [CHANGE_CHANNEL, storeId]);
      return next;
    });
  }

  /** Replaces the schema, unless stored relationships would become invalid under it. */
  writeSchema(storeId: string, schema: Schema): Promise<number> {
    return this.commit(storeId, async (client, head, next) => {
      const current = await this.schemaSource(storeId, head, client);
      if (current?.source === schema.source) return false;
      const { rows } = await client.query<
        Omit<TupleRow, 'object_id' | 'subject_id'> & { wildcard: boolean; count: number }
      >(
        `SELECT object_type, relation, subject_type, subject_relation,
                subject_id = '*' AS wildcard, count(*) AS count
         FROM tuples WHERE store_id = $1 AND deleted_rev = ${LIVE}
         GROUP BY 1, 2, 3, 4, 5`,
        [storeId],
      );
      const violations = rows.flatMap((row) => {
        const { object, relation, subject } = toRelationship({
          ...row,
          object_id: '_',
          subject_id: row.wildcard ? '*' : '_',
        });
        const reason = schema.rejectionReason({ object, relation, subject });
        return reason ? [{ reason, relationships: row.count }] : [];
      });
      if (violations.length) {
        throw conflict(
          'schema_in_use',
          'existing relationships are not valid under the new schema; delete them first',
          violations,
        );
      }
      await client.query('INSERT INTO schemas VALUES ($1, $2, $3)', [storeId, next, schema.source]);
      return true;
    });
  }

  writeRelationships(
    storeId: string,
    updates: Update[],
    preconditions: Precondition[],
  ): Promise<number> {
    return this.commit(storeId, async (client, head, next) => {
      const stored = await this.schemaSource(storeId, head, client);
      if (!stored) throw conflict('schema_missing', `store "${storeId}" has no schema yet`);
      const schema = Schema.compile(stored.source);

      const seen = new Set<string>();
      const problems = updates.flatMap(({ op, relationship }) => {
        const text = formatRelationship(relationship);
        if (seen.has(text)) return [`${text}: appears more than once`];
        seen.add(text);
        const reason = op === 'delete' ? undefined : schema.rejectionReason(relationship);
        return reason ? [`${text}: ${reason}`] : [];
      });
      if (problems.length) throw badRequest('some relationships are not valid', problems);

      for (const [index, { filter, expect }] of preconditions.entries()) {
        const params: unknown[] = [storeId, head];
        const { rowCount } = await client.query(
          `SELECT 1 FROM tuples t WHERE ${VISIBLE} AND ${filterSql(filter, params)} LIMIT 1`,
          params,
        );
        if (Boolean(rowCount) !== (expect === 'exists')) {
          throw conflict('precondition_failed', `precondition ${index} (${expect}) does not hold`);
        }
      }

      const pick = (op: Update['op']) =>
        columnsOf(updates.filter((u) => u.op === op).map((u) => u.relationship));
      const keys = `unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[])`;

      const removed = await client.query(
        `UPDATE tuples t SET deleted_rev = $2
         FROM ${keys} AS k(ot, oi, r, st, si, sr)
         WHERE t.store_id = $1 AND t.deleted_rev = ${LIVE}
           AND t.object_type = k.ot AND t.object_id = k.oi AND t.relation = k.r
           AND t.subject_type = k.st AND t.subject_id = k.si AND t.subject_relation = k.sr`,
        [storeId, next, ...pick('delete')],
      );
      const insert = (op: 'create' | 'touch') =>
        client.query<TupleRow>(
          `INSERT INTO tuples (store_id, object_type, object_id, relation, subject_type,
                               subject_id, subject_relation, created_rev)
           SELECT $1, k.*, $2 FROM ${keys} AS k
           ON CONFLICT DO NOTHING`,
          [storeId, next, ...pick(op)],
        );
      const created = await insert('create');
      if (created.rowCount !== updates.filter((u) => u.op === 'create').length) {
        throw conflict('already_exists', 'a relationship to create already exists');
      }
      const touched = await insert('touch');
      return Boolean(removed.rowCount || created.rowCount || touched.rowCount);
    });
  }

  async query(
    storeId: string,
    revision: number,
    filter: Filter,
    limit: number,
    after?: Relationship,
  ): Promise<Relationship[]> {
    const params: unknown[] = [storeId, revision];
    let where = `${VISIBLE} AND ${filterSql(filter, params)}`;
    if (after) {
      const row = columnsOf([after]).map(([value]) => `$${params.push(value)}`);
      where += ` AND (${COLUMNS}) > (${row.join(', ')})`;
    }
    const { rows } = await this.pool.query<TupleRow>(
      `SELECT ${COLUMNS} FROM tuples t WHERE ${where} ORDER BY ${COLUMNS}
       LIMIT $${params.push(limit)}`,
      params,
    );
    return rows.map(toRelationship);
  }

  /** The change log after `since`, derived from row versions, so it cannot disagree with them. */
  async changes(storeId: string, since: number, limit = 100): Promise<Revision[]> {
    const { rows: revisions } = await this.pool.query<{ revision: number; at: Date }>(
      `SELECT revision, created_at AS at FROM revisions
       WHERE store_id = $1 AND revision > $2 ORDER BY revision LIMIT $3`,
      [storeId, since, limit],
    );
    const last = revisions.at(-1)?.revision;
    if (last === undefined) return [];
    const range = [storeId, since, last];
    const [{ rows: tuples }, { rows: schemas }] = await Promise.all([
      this.pool.query<TupleRow & { revision: number; op: 'added' | 'removed' }>(
        `SELECT created_rev AS revision, 'added' AS op, ${COLUMNS} FROM tuples t
         WHERE store_id = $1 AND created_rev > $2 AND created_rev <= $3
         UNION ALL
         SELECT deleted_rev, 'removed', ${COLUMNS} FROM tuples t
         WHERE store_id = $1 AND deleted_rev > $2 AND deleted_rev <= $3 AND deleted_rev <> ${LIVE}`,
        range,
      ),
      this.pool.query<{ revision: number }>(
        'SELECT revision FROM schemas WHERE store_id = $1 AND revision > $2 AND revision <= $3',
        range,
      ),
    ]);
    const byRevision = new Map<number, Revision>(
      revisions.map((r) => [r.revision, { ...r, schemaChanged: false, changes: [] }]),
    );
    for (const { revision } of schemas) byRevision.get(revision)!.schemaChanged = true;
    for (const row of tuples) {
      const relationship = formatRelationship(toRelationship(row));
      byRevision.get(row.revision)!.changes.push({ op: row.op, relationship });
    }
    return [...byRevision.values()];
  }

  /**
   * Forgets revisions older than the history window. The floor is raised in the same transaction,
   * so a later request for a forgotten revision is refused instead of answered from partial data.
   */
  async collectGarbage(historySeconds: number): Promise<number> {
    return transaction(this.pool, async (client) => {
      const lock = await client.query<{ ok: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext('tuplegate:gc')) AS ok`,
      );
      if (!lock.rows[0].ok) return 0;
      const { rows } = await client.query<{ id: string; floor: number }>(
        `UPDATE stores s SET gc_floor = r.floor
         FROM (SELECT store_id, max(revision) AS floor FROM revisions
               WHERE created_at < now() - make_interval(secs => $1) GROUP BY store_id) r
         WHERE r.store_id = s.id AND r.floor > s.gc_floor
         RETURNING s.id, s.gc_floor AS floor`,
        [historySeconds],
      );
      let deleted = 0;
      for (const { id, floor } of rows) {
        const result = await client.query(
          'DELETE FROM tuples WHERE store_id = $1 AND deleted_rev <= $2',
          [id, floor],
        );
        deleted += result.rowCount ?? 0;
        await client.query('DELETE FROM revisions WHERE store_id = $1 AND revision < $2', [
          id,
          floor,
        ]);
        await client.query(
          `DELETE FROM schemas WHERE store_id = $1 AND revision <
             (SELECT max(revision) FROM schemas WHERE store_id = $1 AND revision <= $2)`,
          [id, floor],
        );
      }
      return deleted;
    });
  }
}
