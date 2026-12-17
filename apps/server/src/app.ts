import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import fastifyStatic from '@fastify/static';
import {
  formatRelationship,
  ID_PATTERN,
  LimitExceededError,
  NAME_PATTERN,
  parseRelationship,
  parseSet,
  parseSubject,
  RefSyntaxError,
  Schema,
  SchemaError,
  UnknownRelationError,
} from '@tuplegate/core';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ChangeHub } from './changes.js';
import type { ApiKey, Config, Role } from './config.js';
import { AppError, badRequest, snapshotExpired } from './errors.js';
import type { Repository } from './repository.js';
import type { AccessService, Consistency } from './service.js';
import type { Tokens } from './tokens.js';

/** Parses a string with one of the core reference parsers, reporting failures as zod issues. */
const ref = <T>(parse: (text: string) => T) =>
  z
    .string()
    .max(512)
    .transform((text, ctx): T => {
      try {
        return parse(text);
      } catch (error) {
        if (!(error instanceof RefSyntaxError)) throw error;
        ctx.addIssue({ code: 'custom', message: error.message });
        return z.NEVER;
      }
    });

const name = z.string().regex(NAME_PATTERN);
const objectId = z.string().regex(ID_PATTERN);
const token = z.string().max(100);
const consistency = z
  .discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('minimize_latency') }),
    z.strictObject({ mode: z.literal('fully_consistent') }),
    z.strictObject({ mode: z.literal('at_least'), token }),
    z.strictObject({ mode: z.literal('exact'), token }),
  ])
  .default({ mode: 'minimize_latency' });
const filter = z.strictObject({
  objectType: name,
  objectId: objectId.optional(),
  relation: name.optional(),
  subjectType: name.optional(),
  subjectId: z.union([objectId, z.literal('*')]).optional(),
  subjectRelation: z.union([name, z.literal('')]).optional(),
});
const limit = z.number().int().min(1).max(1000).default(100);

const bodies = {
  store: z.strictObject({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) }),
  schema: z.strictObject({ source: z.string().max(200_000) }),
  write: z.strictObject({
    updates: z
      .array(
        z.strictObject({
          op: z.enum(['touch', 'create', 'delete']),
          relationship: ref(parseRelationship),
        }),
      )
      .min(1)
      .max(1000),
    preconditions: z
      .array(z.strictObject({ filter, expect: z.enum(['exists', 'absent']) }))
      .max(50)
      .default([]),
  }),
  query: z.strictObject({ filter, limit, cursor: z.string().max(1000).optional(), consistency }),
  check: z.strictObject({ target: ref(parseSet), subject: ref(parseSubject), consistency }),
  checkBatch: z.strictObject({
    targets: z.array(ref(parseSet)).min(1).max(200),
    subject: ref(parseSubject),
    consistency,
  }),
  resources: z.strictObject({
    type: name,
    relation: name,
    subject: ref(parseSubject),
    limit,
    after: objectId.optional(),
    consistency,
  }),
  subjects: z.strictObject({ target: ref(parseSet), type: name, consistency }),
  watch: z.strictObject({ since: token.optional() }),
};

const cursorSchema = z.tuple([z.number().int().min(0), ref(parseRelationship)]);

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw badRequest(
    'the request is not valid',
    result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  );
}

function decodeCursor(cursor: string) {
  try {
    return parse(cursorSchema, JSON.parse(Buffer.from(cursor, 'base64url').toString()));
  } catch {
    throw badRequest('the cursor is not valid');
  }
}

const RANK: Record<Role, number> = { reader: 0, writer: 1, admin: 2 };
const digest = (value: string) => createHash('sha256').update(value).digest();

/** Compares digests of every key in constant time, so timing reveals nothing about secrets. */
function authenticator(keys: ApiKey[]) {
  const known = keys.map((key) => ({ key, hash: digest(key.secret) }));
  return (request: FastifyRequest, needed: Role) => {
    const presented = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    const hash = digest(presented ?? '');
    const match = known.filter((k) => timingSafeEqual(k.hash, hash))[0];
    if (!presented || !match)
      throw new AppError(401, 'unauthenticated', 'a valid API key is required');
    if (RANK[match.key.role] < RANK[needed]) {
      throw new AppError(403, 'permission_denied', `this needs the "${needed}" role`);
    }
  };
}

function toAppError(error: unknown): AppError | undefined {
  if (error instanceof AppError) return error;
  if (error instanceof SchemaError) {
    return new AppError(400, 'invalid_schema', 'the schema is not valid', error.diagnostics);
  }
  if (error instanceof UnknownRelationError) return badRequest(error.message);
  if (error instanceof LimitExceededError) {
    return new AppError(422, 'limit_exceeded', error.message);
  }
  const status = (error as { statusCode?: number }).statusCode;
  if (status && status < 500) {
    return new AppError(status, 'invalid_argument', (error as Error).message);
  }
  return undefined;
}

export interface AppDependencies {
  config: Pick<Config, 'TUPLEGATE_API_KEYS' | 'TUPLEGATE_CONSOLE_DIR' | 'LOG_LEVEL'>;
  repository: Repository;
  service: AccessService;
  hub: ChangeHub;
  tokens: Tokens;
}

export function buildApp(deps: AppDependencies): FastifyInstance {
  const { config, repository, service, hub, tokens } = deps;
  const app = Fastify({ logger: { level: config.LOG_LEVEL }, bodyLimit: 1_048_576 });
  const authenticate = authenticator(config.TUPLEGATE_API_KEYS);
  const allow = (role: Role) => ({
    onRequest: async (request: FastifyRequest) => authenticate(request, role),
  });

  app.setErrorHandler((error, request, reply) => {
    const known = toAppError(error);
    if (!known) request.log.error(error);
    const { status, code, message, details } =
      known ?? new AppError(500, 'internal', 'unexpected error');
    return reply.status(status).send({ error: { code, message, details } });
  });

  const snapshot = (storeId: string, wanted: z.infer<typeof consistency>) => {
    const resolved: Consistency =
      'token' in wanted
        ? { mode: wanted.mode, revision: tokens.read(storeId, wanted.token) }
        : wanted;
    return service.snapshot(storeId, resolved);
  };

  type InStore = { Params: { store: string } };

  app.get('/healthz', async () => {
    await repository.listStores();
    return { status: 'ok' };
  });

  app.get('/v1/stores', allow('reader'), async () => ({ stores: await repository.listStores() }));

  app.post('/v1/stores', allow('admin'), async (request, reply) => {
    const { id } = parse(bodies.store, request.body);
    await repository.createStore(id);
    return reply.status(201).send({ id });
  });

  app.get<InStore>('/v1/stores/:store/schema', allow('reader'), async ({ params }) => {
    const s = await snapshot(params.store, { mode: 'fully_consistent' });
    return { source: s.schema.source, token: tokens.issue(params.store, s.revision) };
  });

  app.put<InStore>('/v1/stores/:store/schema', allow('admin'), async ({ params, body }) => {
    const schema = Schema.compile(parse(bodies.schema, body).source);
    return {
      token: tokens.issue(params.store, await repository.writeSchema(params.store, schema)),
    };
  });

  app.post<InStore>(
    '/v1/stores/:store/relationships/write',
    allow('writer'),
    async ({ params, body }) => {
      const { updates, preconditions } = parse(bodies.write, body);
      const revision = await repository.writeRelationships(params.store, updates, preconditions);
      return { token: tokens.issue(params.store, revision) };
    },
  );

  app.post<InStore>(
    '/v1/stores/:store/relationships/query',
    allow('reader'),
    async ({ params, body }) => {
      const input = parse(bodies.query, body);
      // Later pages read the first page's revision, so writes in between cannot skew them.
      const cursor = input.cursor ? decodeCursor(input.cursor) : undefined;
      const { revision } = await (cursor
        ? service.snapshot(params.store, { mode: 'exact', revision: cursor[0] })
        : snapshot(params.store, input.consistency));
      const rows = await repository.query(
        params.store,
        revision,
        input.filter,
        input.limit + 1,
        cursor?.[1],
      );
      const relationships = rows.slice(0, input.limit).map(formatRelationship);
      const next =
        rows.length > input.limit
          ? Buffer.from(JSON.stringify([revision, relationships.at(-1)])).toString('base64url')
          : undefined;
      return { relationships, cursor: next, token: tokens.issue(params.store, revision) };
    },
  );

  app.post<InStore>('/v1/stores/:store/check', allow('reader'), async ({ params, body }) => {
    const { target, subject, consistency: wanted } = parse(bodies.check, body);
    const s = await snapshot(params.store, wanted);
    const { allowed, cached } = await service.check(s, subject, [target]);
    return {
      allowed: allowed[0],
      cached: cached === 1,
      token: tokens.issue(params.store, s.revision),
    };
  });

  app.post<InStore>('/v1/stores/:store/check/batch', allow('reader'), async ({ params, body }) => {
    const { targets, subject, consistency: wanted } = parse(bodies.checkBatch, body);
    const s = await snapshot(params.store, wanted);
    const { allowed } = await service.check(s, subject, targets);
    return { allowed, token: tokens.issue(params.store, s.revision) };
  });

  app.post<InStore>('/v1/stores/:store/explain', allow('reader'), async ({ params, body }) => {
    const { target, subject, consistency: wanted } = parse(bodies.check, body);
    const s = await snapshot(params.store, wanted);
    const result = await service.explain(s, target, subject);
    return { ...result, token: tokens.issue(params.store, s.revision) };
  });

  app.post<InStore>(
    '/v1/stores/:store/lookup/resources',
    allow('reader'),
    async ({ params, body }) => {
      const input = parse(bodies.resources, body);
      const s = await snapshot(params.store, input.consistency);
      const all = await service.lookupResources(s, input.type, input.relation, input.subject);
      const rest = input.after ? all.filter((id) => id > input.after!) : all;
      return {
        ids: rest.slice(0, input.limit),
        more: rest.length > input.limit,
        token: tokens.issue(params.store, s.revision),
      };
    },
  );

  app.post<InStore>(
    '/v1/stores/:store/lookup/subjects',
    allow('reader'),
    async ({ params, body }) => {
      const input = parse(bodies.subjects, body);
      const s = await snapshot(params.store, input.consistency);
      const { everyone, ids } = await service.lookupSubjects(s, input.target, input.type);
      const list = [...ids].sort();
      return {
        everyone,
        ...(everyone ? { except: list } : { ids: list }),
        token: tokens.issue(params.store, s.revision),
      };
    },
  );

  /** Server-sent events, one per revision. The event id is a token, so clients can resume. */
  app.get<InStore>('/v1/stores/:store/watch', allow('reader'), async (request, reply) => {
    const { store } = request.params;
    const { since } = parse(bodies.watch, request.query);
    const resume = (request.headers['last-event-id'] as string | undefined) ?? since;
    const { head, floor } = await repository.bounds(store);
    const from = resume ? tokens.read(store, resume) : head;
    if (from < floor) throw snapshotExpired();

    const closed = new AbortController();
    reply.raw.on('close', () => closed.abort());
    async function* events() {
      yield ': connected\n\n';
      for await (const batch of hub.stream(store, from, closed.signal)) {
        if (!batch.length) yield ': heartbeat\n\n';
        for (const { revision, ...data } of batch) {
          const id = tokens.issue(store, revision);
          yield `id: ${id}\nevent: revision\ndata: ${JSON.stringify({ token: id, ...data })}\n\n`;
        }
      }
    }
    return reply
      .header('content-type', 'text/event-stream')
      .header('cache-control', 'no-cache')
      .send(Readable.from(events()));
  });

  if (config.TUPLEGATE_CONSOLE_DIR) {
    app.register(fastifyStatic, { root: config.TUPLEGATE_CONSOLE_DIR });
  }
  return app;
}
