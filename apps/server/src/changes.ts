import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { CHANGE_CHANNEL, type Repository, type Revision } from './repository.js';

/**
 * Wakes change streams through LISTEN/NOTIFY. A notification is only a hint that something
 * happened: streams always read from the database by revision, so a lost one delays an event
 * until the next heartbeat but can never drop or reorder it.
 */
export class ChangeHub {
  private readonly emitter = new EventEmitter().setMaxListeners(0);
  private readonly stopping = new AbortController();
  private client?: pg.Client;

  constructor(
    private readonly connectionString: string,
    private readonly repository: Repository,
    private readonly onError: (error: unknown) => void,
    private readonly heartbeatMs = 15_000,
  ) {}

  async start(): Promise<void> {
    const client = new pg.Client({ connectionString: this.connectionString });
    this.client = client;
    client.on('notification', ({ payload }) => this.emitter.emit(`store:${payload}`));
    client.on('error', this.onError);
    client.on('end', () => void this.reconnect());
    await client.connect();
    await client.query(`LISTEN ${CHANGE_CHANNEL}`);
  }

  private async reconnect(): Promise<void> {
    if (this.stopping.signal.aborted) return;
    await delay(1000, undefined, { ref: false });
    if (this.stopping.signal.aborted) return;
    // A failed connect also emits "end", which schedules the next attempt.
    await this.start().catch(this.onError);
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await this.client?.end();
  }

  /** Yields batches of revisions after `since`, or an empty batch as a heartbeat when idle. */
  async *stream(storeId: string, since: number, closed: AbortSignal): AsyncGenerator<Revision[]> {
    const signal = AbortSignal.any([closed, this.stopping.signal]);
    while (!signal.aborted) {
      // Subscribe before reading, so a commit between the read and the wait still wakes us.
      const wait = new AbortController();
      const woken = once(this.emitter, `store:${storeId}`, {
        signal: AbortSignal.any([signal, wait.signal, AbortSignal.timeout(this.heartbeatMs)]),
      }).catch(() => undefined);
      try {
        const batch = await this.repository.changes(storeId, since);
        if (batch.length) {
          since = batch.at(-1)!.revision;
          yield batch;
          continue;
        }
        await woken;
        if (!signal.aborted) yield [];
      } finally {
        wait.abort();
      }
    }
  }
}
