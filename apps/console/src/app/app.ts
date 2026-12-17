import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Schema, SchemaError, type CheckResult, type TraceNode } from '@tuplegate/core';
import { Api, ApiError, type RevisionEvent } from './api';
import { Trace } from './trace';

@Component({
  selector: 'tg-root',
  imports: [FormsModule, Trace],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  protected readonly api = inject(Api);

  protected readonly stores = signal<string[]>([]);
  protected readonly store = signal('');
  protected readonly message = signal('');
  protected readonly connected = signal(false);

  protected readonly saved = signal('');
  protected readonly draft = signal('');
  /** The server's own compiler, running in the browser, so errors appear while typing. */
  protected readonly diagnostics = computed(() => {
    try {
      Schema.compile(this.draft());
      return [];
    } catch (error) {
      if (error instanceof SchemaError) return error.diagnostics;
      throw error;
    }
  });

  private readonly types = computed(() => (this.saved() ? Schema.compile(this.saved()).types : []));
  protected readonly objectTypes = computed(() =>
    this.types()
      .filter((t) => t.members.some((m) => m.kind === 'relation'))
      .map((t) => t.name),
  );
  protected readonly objectType = signal('');
  protected readonly relationships = signal<string[]>([]);
  protected readonly truncated = signal(false);

  protected readonly target = signal('');
  protected readonly subject = signal('');
  protected readonly result = signal<(CheckResult & { trace: TraceNode }) | undefined>(undefined);
  protected readonly events = signal<RevisionEvent[]>([]);

  protected newKey = '';
  protected newRelationship = '';

  constructor() {
    effect(() => {
      if (this.api.key()) void this.attempt(() => this.loadStores());
    });
    effect((onCleanup) => {
      const store = this.store();
      if (!store) return;
      const abort = new AbortController();
      onCleanup(() => abort.abort());
      void this.attempt(() => this.open(store, abort.signal));
    });
    effect(() => {
      const [store, type] = [this.store(), this.objectType()];
      if (store && type) void this.attempt(() => this.loadRelationships(store, type));
    });
  }

  protected async attempt(work: () => Promise<unknown>) {
    this.message.set('');
    try {
      await work();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      const details =
        error instanceof ApiError && Array.isArray(error.details) ? error.details : [];
      const lines = details.map((d) => (typeof d === 'string' ? d : (d.reason ?? d.message)));
      this.message.set(
        [error instanceof Error ? error.message : String(error), ...lines].join('\n'),
      );
    }
  }

  private async loadStores() {
    const { stores } = await this.api.stores();
    this.stores.set(stores.map((s) => s.id));
    this.store.set(this.stores()[0] ?? '');
    if (!stores.length) this.message.set('No stores yet. Load one with: tuplegate push');
  }

  private async open(store: string, signal: AbortSignal) {
    this.events.set([]);
    this.result.set(undefined);
    const { source, token } = await this.api.schema(store);
    if (signal.aborted) return;
    this.useSchema(source);
    this.connected.set(true);
    try {
      for await (const event of this.api.watch(store, token, signal)) {
        this.events.update((events) => [event, ...events].slice(0, 30));
        if (event.schemaChanged) this.useSchema((await this.api.schema(store)).source);
        await this.loadRelationships(store, this.objectType());
        if (this.result()) await this.runCheck();
      }
    } finally {
      if (this.store() === store) this.connected.set(false);
    }
  }

  private useSchema(source: string) {
    // Do not overwrite edits in progress when someone else changes the schema.
    if (this.draft() === this.saved()) this.draft.set(source);
    this.saved.set(source);
    if (!this.objectTypes().includes(this.objectType())) {
      this.objectType.set(this.objectTypes().at(-1) ?? '');
    }
  }

  private async loadRelationships(store: string, type: string) {
    const { relationships, cursor } = await this.api.relationships(store, type);
    if (store !== this.store() || type !== this.objectType()) return;
    this.relationships.set(relationships);
    this.truncated.set(Boolean(cursor));
  }

  protected saveSchema = () => this.api.saveSchema(this.store(), this.draft());
  protected remove = (relationship: string) => this.api.write(this.store(), 'delete', relationship);

  protected add = async () => {
    await this.api.write(this.store(), 'touch', this.newRelationship.trim());
    this.newRelationship = '';
  };

  protected runCheck = async () => {
    this.result.set(undefined);
    this.result.set(
      await this.api.explain(this.store(), this.target().trim(), this.subject().trim()),
    );
  };
}
