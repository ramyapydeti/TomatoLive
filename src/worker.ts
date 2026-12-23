import { pool } from './config/db';
import { redis } from './config/redis';
import { logger } from './config/logger';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker';

async function main(): Promise<void> {
  const worker = await startDispatchWorker();
  let shuttingDown = false;
  const timeoutMs = 12_000;

  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      logger.warn({ signal }, 'Worker shutdown already in progress; ignoring duplicate signal');
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down dispatch worker');

    let exitCode = 0;
    const forceTimer = setTimeout(() => {
      logger.error({ signal, timeoutMs }, 'Dispatch worker shutdown timed out; forcing exit');
      process.exit(1);
    }, timeoutMs);
    forceTimer.unref?.();

    try {
      // Wait for stream loop and active periodic jobs to finish before closing DB pool.
      await worker.stop().catch((err) => {
        exitCode = 1;
        logger.error({ err }, 'Error while stopping dispatch worker');
      });

      await pool.end().catch((err) => {
        exitCode = 1;
        logger.error({ err }, 'Failed to close PostgreSQL pool cleanly');
      });

      if (redis.status !== 'end' && redis.status !== 'wait') {
        try {
          await redis.quit();
        } catch (err) {
          exitCode = 1;
          logger.warn({ err }, 'Redis quit failed during worker shutdown; disconnecting');
          redis.disconnect();
        }
      }
    } finally {
      clearTimeout(forceTimer);
    }

    process.exit(exitCode);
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
