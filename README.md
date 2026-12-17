# tuplegate

[![CI](https://github.com/Milindpatel/tuplegate/actions/workflows/ci.yml/badge.svg)](https://github.com/Milindpatel/tuplegate/actions/workflows/ci.yml)

Tuplegate answers one question for your applications: _can this user do this to that object?_ It is a relationship-based access control service inspired by [Google Zanzibar](https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/). You describe types and permissions in a small schema language, store facts such as "Ann is in the platform group" as relationships, and ask questions over HTTP. Sharing, nested groups, folder inheritance, public links and bans become data and schema instead of `if` statements spread across services.

```
type document {
  relation folder: folder
  relation editor: user | group#member
  relation banned: user | group#member

  permission edit = (editor + folder->edit) - banned
}
```

## Features

- **Schema language** with union (`+`), intersection (`&`), exclusion (`-`) and inheritance (`->`). The compiler reports every problem with its line and column, and rejects recursion through an exclusion, which has no well-defined answer.
- **Check, batch check and explain.** Explain returns the whole derivation, so you can see which branch granted access and which took it away.
- **Lookups in both directions:** which objects a subject can reach, and which subjects can reach an object, including exact answers such as "everyone except Bob".
- **Consistency tokens.** A write returns a token. Passing it to a later check guarantees the check sees that write, on any server instance. Reads can also be pinned to a past revision.
- **Safe writes:** atomic batches, preconditions, and schema changes that are refused if they would orphan stored relationships.
- **Change stream** over server-sent events: ordered, resumable, and fed by every instance.
- **Policy tests** that run offline in CI from a YAML file.
- **Angular console** with live schema diagnostics, a derivation tree and a change feed.

## Quick start

With Docker:

```bash
docker compose up --build
```

Open <http://localhost:8080> and connect with the API key `local-development-key`. The `documents` example store is already loaded. Try the subject `user:bob` with the permission `document:rfc-1#view`, then delete his `banned` relationship and watch the answer change.

Without Docker you need Node.js 22.22.3+ and PostgreSQL 16+:

```bash
npm install
npm run build
cp .env.example .env            # then point DATABASE_URL at your database
npm start

# in another terminal
TUPLEGATE_API_KEY=local-development-key \
  node packages/cli/dist/main.js push examples/documents.yaml --store documents
```

Ask a question:

```bash
curl localhost:8080/v1/stores/documents/check \
  -H 'authorization: Bearer local-development-key' \
  -H 'content-type: application/json' \
  -d '{"subject": "user:ann", "target": "document:rfc-1#edit"}'
# {"allowed":true,"cached":false,"token":"2.GC-7dPXZ8U-C_Xi-"}
```

## Architecture

```mermaid
flowchart LR
  apps[Your services] -->|check, lookup, write| api
  console[Angular console] --> api
  cli[CLI] -->|push| api

  subgraph server[Server, any number of instances]
    api[HTTP API] --> snapshot[Pick a revision]
    snapshot --> cache[Decision cache keyed by revision]
    cache -->|miss| engine[Core engine]
    feed[Change stream]
  end

  engine -->|batched reads, one round per level| pg[(PostgreSQL: versioned relationships)]
  api -->|writes| pg
  pg -->|LISTEN / NOTIFY| feed
  feed -->|server-sent events| apps
  cli -->|policy tests, in memory| engine
```

| Package         | Role                                                                        |
| --------------- | --------------------------------------------------------------------------- |
| `packages/core` | Schema compiler and evaluation engine. No I/O, so it also runs in browsers. |
| `packages/cli`  | `test` runs policy files offline; `push` loads one into a server.           |
| `apps/server`   | Fastify API, PostgreSQL storage, consistency, change stream, history GC.    |
| `apps/console`  | Angular console. Uses the core compiler for diagnostics while you type.     |

**Stack:** TypeScript 6, Node.js 22, Fastify 5, PostgreSQL, Angular 22, Zod 4, Vitest 5 with fast-check.

### How a check is evaluated

The obvious approach is a recursive search. It reads the database once per step, and it needs care with cycles: caching "no" for a group visited in the middle of a cycle gives wrong answers later. Tuplegate does this instead:

1. **Explore in waves.** Starting from the target, each wave loads every newly discovered `object#relation` in at most two batched reads. Round trips follow nesting depth, not graph size.
2. **Solve as equations.** The loaded graph is a system of set equations, solved to its least fixpoint. Cycles and diamonds need no special handling. Permissions are layered so that whatever an exclusion subtracts is final before it is used.
3. **Stop early.** Values are three-valued: proven, ruled out, or unknown. When the target is decided, no more waves run.

"Who has access?" uses the same solver with sets of subjects in place of booleans.

### How consistency works

Every write to a store takes the next revision number while holding that store's row lock, so revisions become visible in order. Relationships are never overwritten: each row records the revisions between which it was live, and a read at revision _N_ sees exactly that state. Schemas are versioned on the same clock.

| Mode               | Reads                                            | Use it for                              |
| ------------------ | ------------------------------------------------ | --------------------------------------- |
| `minimize_latency` | A revision at most `TUPLEGATE_STALENESS_MS` old  | Most checks (the default)               |
| `at_least`         | The token's revision or newer                    | Checks right after a change that counts |
| `fully_consistent` | The newest revision                              | Admin screens                           |
| `exact`            | Precisely the token's revision, while it is kept | Audits, stable pagination               |

A revision never changes, so cached decisions are keyed by revision and never need invalidating.

## API

All endpoints are under `/v1/stores/:store` and take JSON. Send the key as `Authorization: Bearer <secret>`.

| Endpoint                    | Role   | Purpose                                          |
| --------------------------- | ------ | ------------------------------------------------ |
| `PUT /schema`               | admin  | Replace the schema                               |
| `GET /schema`               | reader | Read the current schema                          |
| `POST /relationships/write` | writer | Touch, create or delete, with preconditions      |
| `POST /relationships/query` | reader | List relationships, paged over a single revision |
| `POST /check`               | reader | One decision                                     |
| `POST /check/batch`         | reader | Up to 200 targets for one subject                |
| `POST /explain`             | reader | A decision with its derivation                   |
| `POST /lookup/resources`    | reader | Objects a subject can reach                      |
| `POST /lookup/subjects`     | reader | Subjects that can reach an object                |
| `GET /watch?since=<token>`  | reader | Change stream                                    |

`POST /v1/stores` (admin) creates a store and `GET /v1/stores` lists them.

## Testing

```bash
npm run lint
npm test                 # needs PostgreSQL; set TEST_DATABASE_URL if it is not postgres:postgres@localhost
npm run test:policies    # the example policies, no database needed
```

- **Property tests** compare the engine with a deliberately naive oracle on 4,500 random relationship graphs, over a schema full of mutual recursion, wildcards and nested exclusions. They found a real bug during development: a permission used as a subject was not recognised as a member of itself.
- **Integration tests** run two server instances against a real PostgreSQL database. They cover token consistency across instances, racing conditional writes, change stream ordering under concurrent writers, reconnecting after a lost connection, and history expiry.

### Benchmark

`DATABASE_URL=postgres://... npm run bench` loads 820,000 relationships into a temporary database and times uncached checks. One run on a 2-core cloud VM, with PostgreSQL on the same machine and requests sent one at a time:

| Scenario                                                 | p50     | p99     |
| -------------------------------------------------------- | ------- | ------- |
| Direct member of a 100,000-user group                    | 0.42 ms | 2.50 ms |
| Document editor                                          | 0.44 ms | 3.20 ms |
| Denied, after searching the whole folder chain (max ~13) | 7.23 ms | 18.2 ms |
| Groups a user belongs to                                 | 0.28 ms | 1.30 ms |

These time the engine and database only, not HTTP. The first row took 25 ms until the benchmark exposed a query plan that filtered every member of the group instead of seeking in the index.

## Design decisions and trade-offs

- **One writer at a time per store.** The row lock gives ordered revisions and race-free preconditions at the cost of write throughput. Permission data is read far more than written, and unrelated data can go in separate stores.
- **PostgreSQL only.** There is no Redis or message broker. Notifications are only hints to read the change log, so a lost one delays an event and cannot drop it.
- **No operator precedence.** `a + b - c` is a syntax error until you add parentheses. A misread exclusion is a security hole.
- **Limits fail loudly.** A request that visits more than 10,000 sets or 50 levels returns an error, never a guess. `lookup/resources` is therefore not suited to subjects that can reach tens of thousands of objects.
- **Decisions are cached per process.** It is simple and correct, but instances do not share work.
- **API keys are configured through the environment.** Put a gateway in front if you need rotation or single sign-on.
- **No lockfile is committed.** Direct dependencies are pinned to exact versions; transitive ones can still move.

## Roadmap

- Conditional relationships, such as access that expires
- OpenTelemetry traces and Prometheus metrics
- Streaming resource lookups for very large result sets
- A typed client SDK with token handling built in
- Schema change previews that show who gains or loses access

See the [open issues](https://github.com/Milindpatel/tuplegate/issues) for details.

## License

[MIT](LICENSE)
