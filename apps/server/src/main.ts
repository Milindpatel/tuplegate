import { loadConfig } from './config.js';
import { createServer } from './server.js';

const config = loadConfig(process.env);
const server = await createServer(config);
await server.app.listen({ port: config.PORT, host: config.HOST });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.stop().then(
      () => process.exit(0),
      (error) => {
        console.error(error);
        process.exit(1);
      },
    );
  });
}
