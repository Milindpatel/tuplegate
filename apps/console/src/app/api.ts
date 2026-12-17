import { Injectable, signal } from '@angular/core';
import type { CheckResult, TraceNode } from '@tuplegate/core';

export interface RevisionEvent {
  token: string;
  at: string;
  schemaChanged: boolean;
  changes: { op: 'added' | 'removed'; relationship: string }[];
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly details: unknown,
  ) {
    super(message);
  }
}

const KEY_SLOT = 'tuplegate.key';
const latest = { consistency: { mode: 'fully_consistent' } };

@Injectable({ providedIn: 'root' })
export class Api {
  /** Kept for the browser tab only, so a shared machine does not retain an admin key. */
  readonly key = signal(sessionStorage.getItem(KEY_SLOT) ?? '');

  setKey(key: string) {
    sessionStorage.setItem(KEY_SLOT, key);
    this.key.set(key);
  }

  stores = () => this.call<{ stores: { id: string }[] }>('GET', 'stores');

  schema = (store: string) =>
    this.call<{ source: string; token: string }>('GET', `stores/${store}/schema`);

  saveSchema = (store: string, source: string) =>
    this.call<{ token: string }>('PUT', `stores/${store}/schema`, { source });

  relationships = (store: string, objectType: string) =>
    this.call<{ relationships: string[]; cursor?: string }>(
      'POST',
      `stores/${store}/relationships/query`,
      { filter: { objectType }, limit: 200, ...latest },
    );

  write = (store: string, op: 'touch' | 'delete', relationship: string) =>
    this.call<{ token: string }>('POST', `stores/${store}/relationships/write`, {
      updates: [{ op, relationship }],
    });

  explain = (store: string, target: string, subject: string) =>
    this.call<CheckResult & { trace: TraceNode }>('POST', `stores/${store}/explain`, {
      target,
      subject,
      ...latest,
    });

  /** EventSource cannot send an Authorization header, so the stream is read through fetch. */
  async *watch(store: string, since: string, signal: AbortSignal): AsyncGenerator<RevisionEvent> {
    const response = await fetch(`/v1/stores/${store}/watch?since=${since}`, {
      headers: { authorization: `Bearer ${this.key()}` },
      signal,
    });
    if (!response.ok || !response.body) throw new ApiError('Live updates are unavailable', null);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const messages = (buffer + value).split('\n\n');
      buffer = messages.pop()!;
      for (const message of messages) {
        const data = /^data: (.*)$/m.exec(message);
        if (data) yield JSON.parse(data[1]);
      }
    }
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.key()}`,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = payload?.error;
      throw new ApiError(error?.message ?? `Request failed (${response.status})`, error?.details);
    }
    return payload;
  }
}
