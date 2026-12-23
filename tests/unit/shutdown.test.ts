import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServerShutdown } from '../../src/server';

describe('Phase 9B.2 graceful server shutdown unit tests', () => {
  it('closes tracking hub, HTTP server, database, and Redis in order and ignores duplicate signals', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];

    const shutdown = createServerShutdown({
      server: {
        close: (cb?: (err?: Error) => void) => {
          events.push('server.close');
          cb?.();
          return undefined as never;
        },
        closeAllConnections: () => {
          events.push('server.closeAllConnections');
        },
      },
      closeTrackingHub: async () => {
        events.push('trackingHub.shutdown');
      },
      closeDatabase: async () => {
        events.push('db.end');
      },
      closeRedis: async () => {
        events.push('redis.quit');
      },
      onExit: (code) => {
        exitCodes.push(code);
      },
    });

    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);

    assert.deepEqual(events, [
      'server.close',
      'trackingHub.shutdown',
      'server.closeAllConnections',
      'db.end',
      'redis.quit',
    ]);
    assert.deepEqual(exitCodes, [0]);
  });

  it('continues closing remaining resources on error and exits with code 1', async () => {
    const events: string[] = [];
    const exitCodes: number[] = [];

    const shutdown = createServerShutdown({
      server: {
        close: (cb?: (err?: Error) => void) => {
          events.push('server.close');
          cb?.();
          return undefined as never;
        },
        closeAllConnections: () => {
          events.push('server.closeAllConnections');
        },
      },
      closeTrackingHub: async () => {
        events.push('trackingHub.shutdown');
        throw new Error('tracking close failure');
      },
      closeDatabase: async () => {
        events.push('db.end');
      },
      closeRedis: async () => {
        events.push('redis.quit');
      },
      onExit: (code) => {
        exitCodes.push(code);
      },
    });

    await shutdown('SIGTERM');

    assert.deepEqual(events, [
      'server.close',
      'trackingHub.shutdown',
      'server.closeAllConnections',
      'db.end',
      'redis.quit',
    ]);
    assert.deepEqual(exitCodes, [1]);
  });

  it('enforces bounded shutdown timeout when HTTP server close stalls', async () => {
    const exitCodes: number[] = [];

    const shutdown = createServerShutdown({
      server: {
        close: () => {
          // Intentionally never invoke callback to simulate stalled keep-alive socket
          return undefined as never;
        },
      },
      closeTrackingHub: async () => undefined,
      closeDatabase: async () => undefined,
      closeRedis: async () => undefined,
      timeoutMs: 40,
      onExit: (code) => {
        exitCodes.push(code);
      },
    });

    void shutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(exitCodes, [1]);
  });
});
