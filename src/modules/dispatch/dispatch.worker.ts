import Redis from 'ioredis';
import { createRedisClient, ensureRedisConnected } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { markStaleRidersOffline } from '../locations/locations.service';
import {
  dispatchConsumerGroup,
  dispatchStreamKey,
  DispatchJobPayload,
  expireOverdueOffers,
  processDispatchJob,
  relayPendingOutboxJobs,
  retryExhaustedOrders,
} from './dispatch.service';

export interface WorkerOptions {
  consumerName?: string;
  pollIntervalMs?: number;
  sweepIntervalMs?: number;
  retryIntervalMs?: number;
  streamBlockMs?: number;
  reclaimIdleMs?: number;
  shutdownGraceMs?: number;
}

export function parseStreamFields(fields: string[]): DispatchJobPayload | null {
  const map: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) {
    map[fields[i]] = fields[i + 1];
  }
  const orderId = map.order_id;
  const round = Number(map.dispatch_round);
  if (!orderId || !Number.isInteger(round) || round < 0) {
    return null;
  }
  return {
    order_id: orderId,
    dispatch_round: round,
    ...(map.outbox_id ? { outbox_id: Number(map.outbox_id) } : {}),
  };
}

export async function ensureConsumerGroup(
  client: Redis,
  stream: string = dispatchStreamKey(),
  group: string = dispatchConsumerGroup(),
): Promise<void> {
  await ensureRedisConnected(client);
  try {
    // Use '0' so jobs added before the consumer group existed are never lost.
    await client.xgroup('CREATE', stream, group, '0', 'MKSTREAM');
  } catch (err: unknown) {
    const msg = (err as { message?: string })?.message ?? '';
    if (!msg.includes('BUSYGROUP')) {
      throw err;
    }
  }
}

export async function handleStreamMessage(
  client: Redis,
  stream: string,
  group: string,
  messageId: string,
  fields: string[],
): Promise<boolean> {
  const payload = parseStreamFields(fields);
  if (!payload) {
    logger.warn({ messageId }, 'Skipping malformed dispatch stream message');
    await client.xack(stream, group, messageId);
    return false;
  }

  // Only XACK after PostgreSQL transaction commits inside processDispatchJob.
  const result = await processDispatchJob(payload);
  await client.xack(stream, group, messageId);

  logger.info(
    {
      messageId,
      action: result.action,
      reason: result.reason,
      orderId: result.order_id,
      offerId: result.offer_id,
      riderId: result.rider_id,
    },
    'Dispatch stream message processed',
  );
  return true;
}

/**
 * Reclaim pending messages stuck in crashed/slow workers using XAUTOCLAIM.
 */
export async function reclaimStuckMessages(
  client: Redis,
  consumerName: string,
  minIdleMs: number = env.DISPATCH_RECLAIM_IDLE_MS,
  count: number = 10,
): Promise<number> {
  const stream = dispatchStreamKey();
  const group = dispatchConsumerGroup();
  await ensureRedisConnected(client);

  let cursor = '0-0';
  let reclaimedCount = 0;

  for (let i = 0; i < 5; i++) {
    const raw = (await client.xautoclaim(
      stream,
      group,
      consumerName,
      minIdleMs,
      cursor,
      'COUNT',
      count,
    )) as [string, Array<[string, string[]]>];

    if (!raw || !Array.isArray(raw[1]) || raw[1].length === 0) {
      break;
    }

    const [nextCursor, messages] = raw;
    for (const [messageId, fields] of messages) {
      if (!fields || fields.length === 0) {
        // Message was deleted from stream while pending; ack to clean PEL
        await client.xack(stream, group, messageId);
        continue;
      }
      try {
        await handleStreamMessage(client, stream, group, messageId, fields);
        reclaimedCount += 1;
      } catch (err) {
        logger.error({ err, messageId }, 'Failed to process reclaimed dispatch message');
      }
    }

    cursor = nextCursor;
    if (cursor === '0-0') break;
  }

  return reclaimedCount;
}

export interface RunningWorker {
  consumerName: string;
  stop: () => Promise<void>;
}

export async function startDispatchWorker(
  options: WorkerOptions = {},
): Promise<RunningWorker> {
  const consumerName =
    options.consumerName ?? `worker-${process.pid}-${Date.now()}`;
  const pollIntervalMs = options.pollIntervalMs ?? env.DISPATCH_POLL_INTERVAL_MS;
  const sweepIntervalMs = options.sweepIntervalMs ?? env.DISPATCH_SWEEP_INTERVAL_MS;
  const retryIntervalMs =
    options.retryIntervalMs ?? env.DISPATCH_EXHAUSTED_RETRY_INTERVAL_MS;
  const streamBlockMs = options.streamBlockMs ?? env.DISPATCH_STREAM_BLOCK_MS;
  const reclaimIdleMs = options.reclaimIdleMs ?? env.DISPATCH_RECLAIM_IDLE_MS;
  const shutdownGraceMs = options.shutdownGraceMs ?? 10_000;

  const stream = dispatchStreamKey();
  const group = dispatchConsumerGroup();

  // Dedicated Redis client for blocking XREADGROUP so other Redis commands aren't blocked.
  const streamClient = createRedisClient(`dispatch-${consumerName}`, {
    enableCommandTimeout: false,
    maxRetriesPerRequest: null,
  });

  await ensureConsumerGroup(streamClient, stream, group);

  let stopping = false;
  let stopPromise: Promise<void> | null = null;
  let relayRunning = false;
  let sweepRunning = false;
  let retryRunning = false;
  let reclaimRunning = false;
  const inFlightTasks = new Set<Promise<unknown>>();

  const trackTask = (task: Promise<unknown>): void => {
    const tracked = task.finally(() => {
      inFlightTasks.delete(tracked);
    });
    inFlightTasks.add(tracked);
  };

  const relayTimer = setInterval(() => {
    if (stopping || relayRunning) return;
    relayRunning = true;
    trackTask(
      relayPendingOutboxJobs()
        .catch((err) => logger.error({ err }, 'Outbox relay cycle failed'))
        .finally(() => {
          relayRunning = false;
        }),
    );
  }, pollIntervalMs);

  const sweepTimer = setInterval(() => {
    if (stopping || sweepRunning) return;
    sweepRunning = true;
    trackTask(
      Promise.all([expireOverdueOffers(), markStaleRidersOffline()])
        .catch((err) => logger.error({ err }, 'Dispatch sweeper cycle failed'))
        .finally(() => {
          sweepRunning = false;
        }),
    );
  }, sweepIntervalMs);

  const retryTimer = setInterval(() => {
    if (stopping || retryRunning) return;
    retryRunning = true;
    trackTask(
      retryExhaustedOrders()
        .catch((err) => logger.error({ err }, 'Exhausted retry sweep failed'))
        .finally(() => {
          retryRunning = false;
        }),
    );
  }, retryIntervalMs);

  const reclaimIntervalMs = Math.max(2000, Math.floor(reclaimIdleMs / 3));
  const reclaimTimer = setInterval(() => {
    if (stopping || reclaimRunning) return;
    reclaimRunning = true;
    trackTask(
      reclaimStuckMessages(streamClient, consumerName, reclaimIdleMs)
        .catch((err) => logger.error({ err }, 'Stuck message reclaim cycle failed'))
        .finally(() => {
          reclaimRunning = false;
        }),
    );
  }, reclaimIntervalMs);

  // Trigger an immediate relay & reclaim pass on startup (recover pending work quickly)
  trackTask(
    relayPendingOutboxJobs().catch((err) =>
      logger.error({ err }, 'Initial outbox relay failed'),
    ),
  );
  trackTask(
    reclaimStuckMessages(streamClient, consumerName, reclaimIdleMs).catch((err) =>
      logger.error({ err }, 'Initial reclaim failed'),
    ),
  );

  const loopPromise = (async () => {
    while (!stopping) {
      try {
        const res = (await streamClient.xreadgroup(
          'GROUP',
          group,
          consumerName,
          'COUNT',
          10,
          'BLOCK',
          streamBlockMs,
          'STREAMS',
          stream,
          '>',
        )) as Array<[string, Array<[string, string[]]>]> | null;

        if (!res || stopping) continue;

        for (const [, messages] of res) {
          for (const [messageId, fields] of messages) {
            if (stopping) break;
            try {
              await handleStreamMessage(streamClient, stream, group, messageId, fields);
            } catch (err) {
              logger.error(
                { err, messageId },
                'Error handling dispatch message; leaving unacked for XAUTOCLAIM recovery',
              );
            }
          }
        }
      } catch (err) {
        if (stopping) break;
        logger.error({ err, consumerName }, 'Error in dispatch stream consumer loop');
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();

  logger.info(
    {
      consumerName,
      stream,
      group,
      pollIntervalMs,
      sweepIntervalMs,
      retryIntervalMs,
      exhaustedRetryEnabled: env.DISPATCH_EXHAUSTED_RETRY_ENABLED,
      streamBlockMs,
      reclaimIdleMs,
    },
    'Dispatch worker started',
  );

  return {
    consumerName,
    stop: async () => {
      if (stopPromise) {
        return stopPromise;
      }
      stopPromise = (async () => {
        stopping = true;
        clearInterval(relayTimer);
        clearInterval(sweepTimer);
        clearInterval(retryTimer);
        clearInterval(reclaimTimer);
        // Disconnect to unblock any in-flight XREADGROUP cleanly
        streamClient.disconnect();

        const drain = Promise.allSettled([
          loopPromise,
          ...Array.from(inFlightTasks),
        ]);
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            drain,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                logger.warn(
                  { consumerName, pendingTasks: inFlightTasks.size, shutdownGraceMs },
                  'Dispatch worker drain reached grace period',
                );
                resolve();
              }, shutdownGraceMs);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      })();
      return stopPromise;
    },
  };
}
