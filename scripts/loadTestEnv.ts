import dotenv from 'dotenv';

dotenv.config();

// Isolate test DB and Redis prefix BEFORE any app/config modules evaluate.
const testDbUrl =
  process.env.TEST_DATABASE_URL ||
  (process.env.DATABASE_URL
    ? process.env.DATABASE_URL.replace(/\/[^/?]+(\?|$)/, '/tomato_live_test$1')
    : 'postgresql://postgres:postgres@localhost:5432/tomato_live_test');

if (!new URL(testDbUrl).pathname.endsWith('_test')) {
  throw new Error(
    `Refusing to run load test against non-test database: ${new URL(testDbUrl).pathname}`,
  );
}

process.env.DATABASE_URL = testDbUrl;
process.env.NODE_ENV = 'test';
process.env.ENABLE_EVAL_ENDPOINTS = 'true';
process.env.RATE_LIMIT_ENABLED = 'false';
process.env.PAYMENT_WEBHOOK_SECRET =
  process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
process.env.REDIS_KEY_PREFIX =
  process.env.SIM_REDIS_KEY_PREFIX || `sim:${process.pid}:${Date.now()}:`;
