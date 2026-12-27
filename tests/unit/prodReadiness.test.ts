import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import {
  buildRedisOptions,
  computeRedisRetryDelayMs,
  REDIS_RETRY_BASE_MS,
  REDIS_RETRY_MAX_MS,
} from '../../src/config/redis';

describe('Phase 10.11 Redis reconnect and Express trust proxy', () => {
  it('computes bounded exponential backoff indefinitely without returning null', () => {
    assert.equal(computeRedisRetryDelayMs(1), REDIS_RETRY_BASE_MS);
    assert.equal(computeRedisRetryDelayMs(2), 500);
    assert.equal(computeRedisRetryDelayMs(3), 1000);
    assert.equal(computeRedisRetryDelayMs(4), 2000);
    assert.equal(computeRedisRetryDelayMs(5), 4000);
    assert.equal(computeRedisRetryDelayMs(6), 8000);
    assert.equal(computeRedisRetryDelayMs(7), 16_000);
    assert.equal(computeRedisRetryDelayMs(8), REDIS_RETRY_MAX_MS);
    assert.equal(computeRedisRetryDelayMs(50), REDIS_RETRY_MAX_MS);
    assert.equal(computeRedisRetryDelayMs(1000), REDIS_RETRY_MAX_MS);

    const opts = buildRedisOptions();
    assert.equal(typeof opts.retryStrategy, 'function');
    assert.equal(opts.retryStrategy!(6), 8000);
    assert.equal(opts.retryStrategy!(50), REDIS_RETRY_MAX_MS);
  });

  it('sets Express trust proxy setting safely from option', async () => {
    const defaultApp = createApp({ trustProxy: false });
    assert.strictEqual(defaultApp.get('trust proxy'), false);

    const proxiedApp = createApp({ trustProxy: 1 });
    assert.strictEqual(proxiedApp.get('trust proxy'), 1);

    // Rate-limit middleware works cleanly behind a single proxy hop with X-Forwarded-For.
    const res = await request(proxiedApp)
      .get('/health')
      .set('X-Forwarded-For', '203.0.113.10');
    assert.equal(res.status, 200);
    assert.ok(res.headers['ratelimit-limit']);
  });
});
