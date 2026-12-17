import pg from 'pg';

/** `deleted_rev` of a live row. The largest integer JavaScript represents exactly. */
export const LIVE = Number.MAX_SAFE_INTEGER;

const MIGRATIONS = [
  `
  CREATE TABLE stores (
    id            text PRIMARY KEY,
    head_revision bigint NOT NULL DEFAULT 0,
    gc_floor      bigint NOT NULL DEFAULT 0,
    created_at    timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE revisions (
    store_id   text NOT NULL REFERENCES stores(id),
    revision   bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (store_id, revision)
  );
  CREATE TABLE schemas (
    store_id text NOT NULL REFERENCES stores(id),
    revision bigint NOT NULL,
    source   text NOT NULL,
    PRIMARY KEY (store_id, revision)
  );
  CREATE TABLE tuples (
    store_id         text NOT NULL REFERENCES stores(id),
    object_type      text NOT NULL,
    object_id        text NOT NULL,
    relation         text NOT NULL,
    subject_type     text NOT NULL,
    subject_id       text NOT NULL,
    subject_relation text NOT NULL DEFAULT '',
    created_rev      bigint NOT NULL,
    deleted_rev      bigint NOT NULL DEFAULT ${LIVE},
    CHECK (deleted_rev > created_rev)
  );
  CREATE UNIQUE INDEX tuples_live ON tuples
    (store_id, object_type, object_id, relation, subject_type, subject_id, subject_relation)
    WHERE deleted_rev = ${LIVE};
  -- Two partial indexes: finding the few subject sets on a relation must not scan its plain
  -- subjects, of which there can be millions.
  CREATE INDEX tuples_plain ON tuples
    (store_id, object_type, object_id, relation, subject_type, subject_id)
    WHERE subject_relation = '';
  CREATE INDEX tuples_sets ON tuples
    (store_id, object_type, object_id, relation)
    WHERE subject_relation <> '';
  CREATE INDEX tuples_reverse ON tuples (store_id, subject_type, subject_id, subject_relation);
  CREATE INDEX tuples_created ON tuples (store_id, created_rev);
  CREATE INDEX tuples_deleted ON tuples (store_id, deleted_rev) WHERE deleted_rev <> ${LIVE};
  `,
];

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 20,
    statement_timeout: 10_000,
    types: {
      // Revisions are bigint but always within the safe integer range.
      getTypeParser: ((oid: number, format?: 'text') =>
        oid === pg.types.builtins.INT8
          ? Number
          : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
    },
  });
}

export async function transaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let failure: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    // If even the rollback fails, the connection is broken and must not return to the pool.
    await client.query('ROLLBACK').catch((e: Error) => (failure = e));
    throw error;
  } finally {
    client.release(failure);
  }
}

export async function migrate(pool: pg.Pool): Promise<void> {
  await transaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('tuplegate:migrate'))`);
    await client.query('CREATE TABLE IF NOT EXISTS migrations (version int PRIMARY KEY)');
    const { rows } = await client.query<{ version: number }>(
      'SELECT coalesce(max(version), 0) AS version FROM migrations',
    );
    for (let version = rows[0].version + 1; version <= MIGRATIONS.length; version++) {
      await client.query(MIGRATIONS[version - 1]);
      await client.query('INSERT INTO migrations VALUES ($1)', [version]);
    }
  });
}
