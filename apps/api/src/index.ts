import { buildApp } from './app.js';
import { config } from './config.js';
import { closePool } from './db/pool.js';

const app = buildApp();

async function main(): Promise<void> {
  await app.listen({ port: config.PORT, host: '0.0.0.0' });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.close();
    await closePool();
    process.exit(0);
  });
}

main().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
