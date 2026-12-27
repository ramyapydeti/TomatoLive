import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv } from '../../src/config/env';

const VALID_PROD_ENV = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://app:placeholder@db.internal:5432/tomato_live',
  REDIS_URL: 'rediss://default:placeholder@redis.internal:6379',
  JWT_SECRET: 'prod-jwt-secret-placeholder-min-32-chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_prod_placeholder_value',
  CORS_ORIGIN: 'https://app.example.com',
};

describe('Phase 9B.1 production environment validation', () => {
  it('rejects missing or default JWT_SECRET in production without leaking secret values', () => {
    assert.throws(
      () => loadEnv({ ...VALID_PROD_ENV, JWT_SECRET: undefined }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return (
          msg.includes('JWT_SECRET') &&
          !msg.includes('dev-change-me-in-production-min-16-chars')
        );
      },
    );

    assert.throws(
      () =>
        loadEnv({
          ...VALID_PROD_ENV,
          JWT_SECRET: 'dev-change-me-in-production-min-16-chars',
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return (
          msg.includes('JWT_SECRET') &&
          !msg.includes('dev-change-me-in-production-min-16-chars')
        );
      },
    );
  });

  it('rejects missing or default PAYMENT_WEBHOOK_SECRET in production without leaking secret values', () => {
    assert.throws(
      () => loadEnv({ ...VALID_PROD_ENV, PAYMENT_WEBHOOK_SECRET: undefined }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return (
          msg.includes('PAYMENT_WEBHOOK_SECRET') &&
          !msg.includes('whsec_aiopen_r2_test')
        );
      },
    );

    assert.throws(
      () =>
        loadEnv({
          ...VALID_PROD_ENV,
          PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return (
          msg.includes('PAYMENT_WEBHOOK_SECRET') &&
          !msg.includes('whsec_aiopen_r2_test')
        );
      },
    );
  });

  it('rejects wildcard or empty CORS_ORIGIN in production', () => {
    assert.throws(
      () => loadEnv({ ...VALID_PROD_ENV, CORS_ORIGIN: '*' }),
      /CORS_ORIGIN/,
    );
    assert.throws(
      () => loadEnv({ ...VALID_PROD_ENV, CORS_ORIGIN: undefined }),
      /CORS_ORIGIN/,
    );
    assert.throws(
      () => loadEnv({ ...VALID_PROD_ENV, CORS_ORIGIN: '   ' }),
      /CORS_ORIGIN/,
    );
  });

  it('accepts valid production configuration', () => {
    const cfg = loadEnv(VALID_PROD_ENV);
    assert.equal(cfg.NODE_ENV, 'production');
    assert.equal(cfg.CORS_ORIGIN, 'https://app.example.com');
  });

  it('preserves existing defaults in development and test environments', () => {
    const devCfg = loadEnv({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://tomato:tomato@localhost:5432/tomato_live',
      REDIS_URL: 'redis://localhost:6379',
    });
    assert.equal(devCfg.NODE_ENV, 'development');
    assert.equal(devCfg.CORS_ORIGIN, '*');

    const testCfg = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://tomato:tomato@localhost:5432/tomato_live_test',
      REDIS_URL: 'redis://localhost:6379',
    });
    assert.equal(testCfg.NODE_ENV, 'test');
    assert.equal(testCfg.CORS_ORIGIN, '*');
  });

  it('returns actual boolean values for default and explicit boolean env vars', () => {
    const defaultCfg = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://tomato:tomato@localhost:5432/tomato_live_test',
      REDIS_URL: 'redis://localhost:6379',
      ENABLE_EVAL_ENDPOINTS: undefined,
      RATE_LIMIT_ENABLED: undefined,
      DISPATCH_DECISIONS_ENABLED: undefined,
      DISPATCH_EXHAUSTED_RETRY_ENABLED: undefined,
    });
    assert.strictEqual(defaultCfg.ENABLE_EVAL_ENDPOINTS, false);
    assert.strictEqual(defaultCfg.RATE_LIMIT_ENABLED, true);
    assert.strictEqual(defaultCfg.DISPATCH_DECISIONS_ENABLED, true);
    assert.strictEqual(defaultCfg.DISPATCH_EXHAUSTED_RETRY_ENABLED, true);

    const explicitCfg = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://tomato:tomato@localhost:5432/tomato_live_test',
      REDIS_URL: 'redis://localhost:6379',
      ENABLE_EVAL_ENDPOINTS: 'true',
      RATE_LIMIT_ENABLED: '0',
      DISPATCH_DECISIONS_ENABLED: '1',
      DISPATCH_EXHAUSTED_RETRY_ENABLED: 'false',
    });
    assert.strictEqual(explicitCfg.ENABLE_EVAL_ENDPOINTS, true);
    assert.strictEqual(explicitCfg.RATE_LIMIT_ENABLED, false);
    assert.strictEqual(explicitCfg.DISPATCH_DECISIONS_ENABLED, true);
    assert.strictEqual(explicitCfg.DISPATCH_EXHAUSTED_RETRY_ENABLED, false);
  });

  it('validates TRUST_PROXY safely without allowing permissive "true"', () => {
    const base = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://app:placeholder@db.internal:5432/tomato_live',
      REDIS_URL: 'rediss://default:placeholder@redis.internal:6379',
      JWT_SECRET: 'prod-jwt-secret-placeholder-min-32-chars',
      PAYMENT_WEBHOOK_SECRET: 'whsec_prod_placeholder_value',
      CORS_ORIGIN: 'https://app.example.com',
    };

    assert.strictEqual(loadEnv({ ...base, TRUST_PROXY: undefined }).TRUST_PROXY, false);
    assert.strictEqual(loadEnv({ ...base, TRUST_PROXY: 'false' }).TRUST_PROXY, false);
    assert.strictEqual(loadEnv({ ...base, TRUST_PROXY: '0' }).TRUST_PROXY, false);
    assert.strictEqual(loadEnv({ ...base, TRUST_PROXY: '1' }).TRUST_PROXY, 1);
    assert.strictEqual(loadEnv({ ...base, TRUST_PROXY: '2' }).TRUST_PROXY, 2);

    assert.throws(() => loadEnv({ ...base, TRUST_PROXY: 'true' }), /TRUST_PROXY/);
    assert.throws(() => loadEnv({ ...base, TRUST_PROXY: '-1' }), /TRUST_PROXY/);
    assert.throws(() => loadEnv({ ...base, TRUST_PROXY: '11' }), /TRUST_PROXY/);
    assert.throws(() => loadEnv({ ...base, TRUST_PROXY: '1.5' }), /TRUST_PROXY/);
    assert.throws(() => loadEnv({ ...base, TRUST_PROXY: 'loopback' }), /TRUST_PROXY/);
  });
});
