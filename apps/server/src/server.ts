import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { ChangeHub } from './changes.js';
import type { Config } from './config.js';
import { createPool, migrate } from './db.js';
import { Repository } from './repository.js';
import { AccessService } from './service.js';
import { Tokens } from './tokens.js';

const SHUTDOWN_GRACE_MS = 3000;

export interface RunningServer {
  app: FastifyInstance;
  repository: Repository;
  stop(): Promise<void>;
}

/** Wires the service together. Used by the entry point and by the integration tests. */
export async function createServer(config: Config): Promise<RunningServer> {
  const pool = createPool(config.DATABASE_URL);
  await migrate(pool);
  const repository = new Repository(pool);
  const hub = new ChangeHub(config.DATABASE_URL, repository, (error) => app.log.error(error));
  const app = buildApp({
    config: {
      ...config,
      TUPLEGATE_CONSOLE_DIR: config.TUPLEGATE_CONSOLE_DIR && resolve(config.TUPLEGATE_CONSOLE_DIR),
    },
    repository,
    hub,
    tokens: new Tokens(config.TUPLEGATE_TOKEN_SECRET),
    service: new AccessService(repository, {
      stalenessMs: config.TUPLEGATE_STALENESS_MS,
      cacheEntries: config.TUPLEGATE_CACHE_ENTRIES,
    }),
  });
  pool.on('error', (error) => app.log.error(error));
  await hub.start();

  const collector = setInterval(() => {
    repository
      .collectGarbage(config.TUPLEGATE_HISTORY_SECONDS)
      .then((deleted) => deleted && app.log.info({ deleted }, 'collected old revisions'))
      .catch((error) => app.log.error(error));
  }, config.TUPLEGATE_GC_INTERVAL_SECONDS * 1000);

  return {
    app,
    repository,
    async stop() {
      clearInterval(collector);
      // Ends open change streams first, otherwise closing the server would wait for them.
      await hub.stop();
      // Node waits forever for a client that connected but never sent a request, so after a grace
      // period for requests in flight, drop whatever is still open.
      const force = setTimeout(() => app.server.closeAllConnections(), SHUTDOWN_GRACE_MS);
      await app.close();
      clearTimeout(force);
      await pool.end();
    },
  };
}
