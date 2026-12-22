import dotenv from 'dotenv';

dotenv.config();

// Derive a separate test database URL (never mutate the dev database).
const testDbUrl =
  process.env.TEST_DATABASE_URL ||
  (process.env.DATABASE_URL
    ? process.env.DATABASE_URL.replace(/\/[^/?]+(\?|$)/, '/tomato_live_test$1')
    : 'postgresql://postgres:postgres@localhost:5432/tomato_live_test');

if (!new URL(testDbUrl).pathname.endsWith('_test')) {
  throw new Error(
    `Refusing to run integration tests against non-test database: ${new URL(testDbUrl).pathname}`,
  );
}

process.env.DATABASE_URL = testDbUrl;
process.env.NODE_ENV = 'test';
process.env.ENABLE_EVAL_ENDPOINTS = 'true';
process.env.RATE_LIMIT_ENABLED = 'false';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
// Isolate Redis keys per test process — never flush the shared Redis database.
process.env.REDIS_KEY_PREFIX =
  process.env.TEST_REDIS_KEY_PREFIX || `test:${process.pid}:`;
process.env.DISPATCH_OFFER_TTL_SECONDS =
  process.env.TEST_DISPATCH_OFFER_TTL_SECONDS || '30';
