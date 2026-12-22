import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { pool } from './config/db';
import { redis } from './config/redis';
import { defaultTrackingHub } from './modules/tracking/tracking.hub';

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info(
    { port: env.PORT, docs: `http://localhost:${env.PORT}/docs` },
    'Tomato Live API server started',
  );
});

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'Shutting down API server');
  await defaultTrackingHub.shutdown().catch(() => undefined);
  server.close(async () => {
    await pool.end().catch(() => undefined);
    if (redis.status !== 'end' && redis.status !== 'wait') {
      await redis.quit().catch(() => undefined);
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
