import { Server } from 'node:http';
import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { pool } from './config/db';
import { redis } from './config/redis';
import { defaultTrackingHub } from './modules/tracking/tracking.hub';

export interface GracefulShutdownDeps {
  server: Pick<Server, 'close'> & { closeAllConnections?: () => void };
  closeTrackingHub: () => Promise<void>;
  closeDatabase: () => Promise<void>;
  closeRedis: () => Promise<void>;
  onExit: (code: number) => void;
  timeoutMs?: number;
}

/**
 * Create an idempotent, bounded graceful shutdown handler.
 * Prevents duplicate execution across multiple SIGINT/SIGTERM signals and
 * guarantees keep-alive sockets cannot stall container termination forever.
 */
export function createServerShutdown(deps: GracefulShutdownDeps) {
  let shuttingDown = false;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  return async (signal: string): Promise<void> => {
    if (shuttingDown) {
      logger.warn({ signal }, 'Shutdown already in progress; ignoring duplicate signal');
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down API server');

    let exitCode = 0;
    const forceTimer = setTimeout(() => {
      logger.error({ signal, timeoutMs }, 'API server shutdown timed out; forcing exit');
      deps.onExit(1);
    }, timeoutMs);
    forceTimer.unref?.();

    try {
      const serverClosed = new Promise<void>((resolve, reject) => {
        deps.server.close((err) => (err ? reject(err) : resolve()));
      });

      // End SSE streams and Redis Pub/Sub subscriber first, then release keep-alive sockets.
      await deps.closeTrackingHub().catch((err) => {
        exitCode = 1;
        logger.error({ err }, 'Failed to shut down tracking hub cleanly');
      });
      deps.server.closeAllConnections?.();

      await serverClosed.catch((err) => {
        exitCode = 1;
        logger.error({ err }, 'Failed to close HTTP server cleanly');
      });

      await deps.closeDatabase().catch((err) => {
        exitCode = 1;
        logger.error({ err }, 'Failed to close PostgreSQL pool cleanly');
      });

      await deps.closeRedis().catch((err) => {
        exitCode = 1;
        logger.error({ err }, 'Failed to close Redis client cleanly');
      });
    } finally {
      clearTimeout(forceTimer);
    }

    deps.onExit(exitCode);
  };
}

if (require.main === module) {
  const app = createApp();

  const server = app.listen(env.PORT, () => {
    logger.info(
      { port: env.PORT, docs: `http://localhost:${env.PORT}/docs` },
      'Tomato Live API server started',
    );
  });

  const shutdown = createServerShutdown({
    server,
    closeTrackingHub: () => defaultTrackingHub.shutdown(),
    closeDatabase: () => pool.end(),
    closeRedis: async () => {
      if (redis.status !== 'end' && redis.status !== 'wait') {
        try {
          await redis.quit();
        } catch {
          redis.disconnect();
        }
      }
    },
    onExit: (code) => process.exit(code),
  });

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
