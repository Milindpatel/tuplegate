import {
  checkMany,
  explain,
  formatSet,
  formatSubject,
  lookupResources,
  lookupSubjects,
  Schema,
  type SetRef,
  type SubjectRef,
} from '@tuplegate/core';
import { badRequest, conflict, snapshotExpired } from './errors.js';
import { Lru } from './lru.js';
import type { Repository } from './repository.js';

export type Consistency =
  | { mode: 'minimize_latency' }
  | { mode: 'fully_consistent' }
  | { mode: 'at_least' | 'exact'; revision: number };

export interface Snapshot {
  storeId: string;
  revision: number;
  schema: Schema;
}

/** Chooses a revision for each request, then evaluates against that immutable snapshot. */
export class AccessService {
  private readonly heads = new Map<string, { revision: number; readAt: number }>();
  private readonly schemas = new Lru<Schema>(500);
  private readonly decisions: Lru<boolean>;

  constructor(
    private readonly repository: Repository,
    private readonly options: { stalenessMs: number; cacheEntries: number },
  ) {
    this.decisions = new Lru(options.cacheEntries);
  }

  async snapshot(storeId: string, consistency: Consistency): Promise<Snapshot> {
    const revision = await this.resolveRevision(storeId, consistency);
    const key = `${storeId}@${revision}`;
    let schema = this.schemas.get(key);
    if (!schema) {
      const stored = await this.repository.schemaSource(storeId, revision);
      if (!stored) throw conflict('schema_missing', `store "${storeId}" has no schema yet`);
      const versionKey = `${storeId}@schema:${stored.revision}`;
      schema = this.schemas.get(versionKey) ?? Schema.compile(stored.source);
      this.schemas.set(versionKey, schema);
      this.schemas.set(key, schema);
    }
    return { storeId, revision, schema };
  }

  private async resolveRevision(storeId: string, consistency: Consistency): Promise<number> {
    const recent = this.heads.get(storeId);
    if (recent && performance.now() - recent.readAt < this.options.stalenessMs) {
      if (consistency.mode === 'minimize_latency') return recent.revision;
      if (consistency.mode === 'at_least' && recent.revision >= consistency.revision) {
        return recent.revision;
      }
    }
    const readAt = performance.now();
    const { head, floor } = await this.repository.bounds(storeId);
    this.heads.set(storeId, { revision: head, readAt });
    if (consistency.mode !== 'at_least' && consistency.mode !== 'exact') return head;
    if (consistency.revision > head) throw badRequest('the token is from a future revision');
    if (consistency.mode === 'at_least') return head;
    if (consistency.revision < floor) throw snapshotExpired();
    return consistency.revision;
  }

  /**
   * Decisions are cached by revision. A revision never changes, so entries are never invalidated:
   * newer revisions simply use new keys and old entries age out.
   */
  async check(snapshot: Snapshot, subject: SubjectRef, targets: SetRef[]) {
    const { storeId, revision, schema } = snapshot;
    const keys = targets.map(
      (t) => `${storeId}@${revision}|${formatSet(t)}|${formatSubject(subject)}`,
    );
    const results = keys.map((key) => this.decisions.get(key));
    const missing = targets.flatMap((_, i) => (results[i] === undefined ? [i] : []));
    if (missing.length) {
      const reader = this.repository.reader(storeId, revision);
      const pending = missing.map((i) => targets[i]);
      const { allowed } = await checkMany(schema, reader, subject, pending);
      missing.forEach((i, n) => {
        results[i] = allowed[n];
        this.decisions.set(keys[i], allowed[n]);
      });
    }
    return { allowed: results as boolean[], cached: targets.length - missing.length };
  }

  explain({ storeId, revision, schema }: Snapshot, target: SetRef, subject: SubjectRef) {
    return explain(schema, this.repository.reader(storeId, revision), target, subject);
  }

  lookupResources(s: Snapshot, type: string, relation: string, subject: SubjectRef) {
    const reader = this.repository.reader(s.storeId, s.revision);
    return lookupResources(s.schema, reader, type, relation, subject);
  }

  lookupSubjects(s: Snapshot, target: SetRef, subjectType: string) {
    const reader = this.repository.reader(s.storeId, s.revision);
    return lookupSubjects(s.schema, reader, target, subjectType);
  }
}
