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
      if (times > 5) {
        return null; // Stop aggressive retrying during outage
      }
      return Math.min(times * 250, 2000);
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
 * Always attaches an error handler that never logs credentials.
 */
export function createRedisClient(
  role: string,
  overrides?: {
    enableCommandTimeout?: boolean;
    maxRetriesPerRequest?: number | null;
  },
): Redis {
  const client = new Redis(env.REDIS_URL, buildRedisOptions(overrides));
  client.on('error', (err) => {
    logger.error(
      {
        redisRole: role,
        target: describeRedisTarget(),
        code: (err as { code?: string }).code,
        message: err.message,
      },
      'Redis client error',
    );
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
