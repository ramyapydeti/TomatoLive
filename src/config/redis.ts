import Redis, { RedisOptions } from 'ioredis';
import { env } from './env';
import { logger } from './logger';

/**
 * Return a credential-free description of the configured Redis target for safe logging.
 */
export function describeRedisTarget(urlString: string = env.REDIS_URL): string {
  try {
    const parsed = new URL(urlString);
    const tls = parsed.protocol === 'rediss:' || env.REDIS_TLS === true;
    const port = parsed.port || (tls ? '6380' : '6379');
    return `${parsed.hostname}:${port}${tls ? ' (TLS)' : ''}`;
  } catch {
    return 'invalid-redis-url';
  }
}

export const REDIS_RETRY_BASE_MS = 250;
export const REDIS_RETRY_MAX_MS = 30_000;
export const REDIS_ERROR_LOG_INTERVAL_MS = 15_000;

/**
 * Bounded exponential backoff delay (ms) for indefinite Redis reconnection.
 * Never returns null so transient cloud Redis restarts self-heal automatically.
 */
export function computeRedisRetryDelayMs(
  attempt: number,
  baseMs: number = REDIS_RETRY_BASE_MS,
  maxMs: number = REDIS_RETRY_MAX_MS,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  // Cap exponent to avoid floating-point overflow on very long outages.
  const exponent = Math.min(safeAttempt - 1, 16);
  return Math.min(maxMs, baseMs * Math.pow(2, exponent));
}

export function buildRedisOptions(overrides?: {
  enableCommandTimeout?: boolean;
  maxRetriesPerRequest?: number | null;
  keyPrefix?: string;
}): RedisOptions {
  const isTls =
    env.REDIS_URL.startsWith('rediss://') || env.REDIS_TLS === true;

  const options: RedisOptions = {
    lazyConnect: true,
    connectTimeout: env.REDIS_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest:
      overrides?.maxRetriesPerRequest !== undefined
        ? overrides.maxRetriesPerRequest
        : 2,
    retryStrategy(times) {
      return computeRedisRetryDelayMs(times);
    },
    ...(overrides?.enableCommandTimeout !== false
      ? { commandTimeout: env.REDIS_COMMAND_TIMEOUT_MS }
      : {}),
    ...(isTls ? { tls: {} } : {}),
  };

  if (overrides?.keyPrefix) {
    options.keyPrefix = overrides.keyPrefix;
  }

  return options;
}

/**
 * Create a dedicated Redis client (used for Pub/Sub subscribers and blocking stream consumers).
 * Always attaches a throttled error handler that never logs credentials.
 */
export function createRedisClient(
  role: string,
  overrides?: {
    enableCommandTimeout?: boolean;
    maxRetriesPerRequest?: number | null;
  },
): Redis {
  const client = new Redis(env.REDIS_URL, buildRedisOptions(overrides));
  let lastErrorLogAt = 0;
  let lastErrorCode: string | undefined;
  let suppressedErrors = 0;

  client.on('error', (err) => {
    const code = (err as { code?: string }).code;
    const now = Date.now();
    const shouldLog =
      lastErrorLogAt === 0 ||
      code !== lastErrorCode ||
      now - lastErrorLogAt >= REDIS_ERROR_LOG_INTERVAL_MS;

    if (!shouldLog) {
      suppressedErrors += 1;
      return;
    }

    const skipped = suppressedErrors;
    suppressedErrors = 0;
    lastErrorLogAt = now;
    lastErrorCode = code;

    logger.error(
      {
        redisRole: role,
        target: describeRedisTarget(),
        code,
        message: err.message,
        ...(skipped > 0 ? { suppressedErrors: skipped } : {}),
      },
      'Redis client error',
    );
  });

  client.on('ready', () => {
    if (suppressedErrors > 0) {
      logger.info(
        {
          redisRole: role,
          target: describeRedisTarget(),
          suppressedErrors,
        },
        'Redis client recovered after transient errors',
      );
    }
    lastErrorLogAt = 0;
    lastErrorCode = undefined;
    suppressedErrors = 0;
  });

  return client;
}

export function redisKey(name: string, prefix: string = env.REDIS_KEY_PREFIX): string {
  return prefix ? `${prefix}${name}` : name;
}

export const redis = createRedisClient('default');

export async function ensureRedisConnected(client: Redis = redis): Promise<void> {
  if (client.status === 'ready') return;
  if (client.status === 'wait') {
    await client.connect();
  }
}

export async function checkRedisHealth(
  timeoutMs: number = env.REDIS_COMMAND_TIMEOUT_MS,
): Promise<boolean> {
  try {
    await ensureRedisConnected(redis);
    let timer: NodeJS.Timeout | undefined;
    try {
      const pong = await Promise.race([
        redis.ping(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Redis PING timeout')), timeoutMs);
        }),
      ]);
      return pong === 'PONG';
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return false;
  }
}
