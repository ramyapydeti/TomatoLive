import { pool } from './config/db';
import { redis } from './config/redis';
import { logger } from './config/logger';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker';

async function main(): Promise<void> {
  const worker = await startDispatchWorker();

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down dispatch worker');
    await worker.stop();
    await pool.end().catch(() => undefined);
    if (redis.status !== 'end' && redis.status !== 'wait') {
      await redis.quit().catch(() => undefined);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'Unhandled promise rejection in dispatch worker');
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'Dispatch worker failed to start');
  process.exit(1);
});
