import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const DEFAULT_DEV_JWT_SECRET = 'dev-change-me-in-production-min-16-chars';
const DEFAULT_DEV_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

const booleanFromString = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

// Only allow explicit disabled ("false"/"0") or bounded integer hop count (1..10).
// Reject "true" so arbitrary X-Forwarded-For headers are never blindly trusted.
const trustProxySchema = z
  .string()
  .trim()
  .refine(
    (v) => v === 'false' || /^(?:[0-9]|10)$/.test(v),
    'TRUST_PROXY must be "false" or an integer hop count from 0 to 10 (never "true")',
  )
  .transform((v): false | number => {
    if (v === 'false' || v === '0') return false;
    return Number(v);
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  CORS_ORIGIN: z.string().default('*'),
  TRUST_PROXY: trustProxySchema.default(false),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://tomato:tomato@localhost:5432/tomato_live'),
  REDIS_URL: z
    .string()
    .min(1)
    .refine(
      (val) => val.startsWith('redis://') || val.startsWith('rediss://'),
      'REDIS_URL must start with redis:// or rediss://',
    )
    .default('redis://localhost:6379'),
  REDIS_TLS: booleanFromString.optional(),
  REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  REDIS_KEY_PREFIX: z.string().default(''),

  JWT_SECRET: z
    .string()
    .min(16, 'JWT_SECRET must be at least 16 characters')
    .default(DEFAULT_DEV_JWT_SECRET),
  JWT_EXPIRES_IN: z.string().default('24h'),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default(DEFAULT_DEV_WEBHOOK_SECRET),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_ENDPOINTS: booleanFromString.default(false),

  RATE_LIMIT_ENABLED: booleanFromString.default(true),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(300),

  DISPATCH_STREAM_KEY: z.string().min(1).default('dispatch:orders'),
  DISPATCH_CONSUMER_GROUP: z.string().min(1).default('dispatch-workers'),
  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  DISPATCH_RECLAIM_IDLE_MS: z.coerce.number().int().positive().default(15000),
  DISPATCH_RADII_KM: z.string().min(1).default('3,6,12'),
  DISPATCH_ALGORITHM: z.enum(['distance', 'weighted']).default('weighted'),
  DISPATCH_WEIGHT_DISTANCE: z.coerce.number().finite().min(0).default(0.35),
  DISPATCH_WEIGHT_RELIABILITY: z.coerce.number().finite().min(0).default(0.3),
  DISPATCH_WEIGHT_WORKLOAD: z.coerce.number().finite().min(0).default(0.2),
  DISPATCH_WEIGHT_GPS: z.coerce.number().finite().min(0).default(0.1),
  DISPATCH_WEIGHT_FAIRNESS: z.coerce.number().finite().min(0).default(0.05),
  DISPATCH_FAIRNESS_WINDOW_MINUTES: z.coerce.number().int().positive().default(60),
  DISPATCH_DECISIONS_ENABLED: booleanFromString.default(true),
  DISPATCH_DECISION_MAX_CANDIDATES: z.coerce.number().int().finite().min(1).max(100).default(20),
  DISPATCH_DECISION_RETENTION_DAYS: z.coerce.number().int().finite().min(1).max(3650).default(30),
  DISPATCH_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  DISPATCH_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  DISPATCH_STREAM_BLOCK_MS: z.coerce.number().int().positive().default(2000),
  DISPATCH_EXHAUSTED_RETRY_ENABLED: booleanFromString.default(true),
  DISPATCH_EXHAUSTED_MAX_RETRIES: z.coerce.number().int().min(0).default(5),
  DISPATCH_EXHAUSTED_BASE_BACKOFF_SECONDS: z.coerce.number().int().positive().default(15),
  DISPATCH_EXHAUSTED_MAX_BACKOFF_SECONDS: z.coerce.number().int().positive().default(300),
  DISPATCH_EXHAUSTED_RETRY_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  DISPATCH_EXHAUSTED_RETRY_BATCH_SIZE: z.coerce.number().int().positive().default(25),
  RIDER_OFFLINE_AFTER_SECONDS: z.coerce.number().int().positive().default(60),

  TRACKING_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(20000),
  ETA_AVG_SPEED_KMPH: z.coerce.number().positive().default(25),
  ETA_RECALC_MIN_DISTANCE_METERS: z.coerce.number().min(0).default(50),
  ETA_RECALC_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(15000),

  AI_PROVIDER: z.enum(['fallback', 'gemini', 'openai']).default('fallback'),
  AI_API_KEY: z.string().optional().default(''),
  AI_MODEL: z.string().optional().default(''),
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  SUPPORT_MAX_MESSAGE_LENGTH: z.coerce.number().int().positive().default(1000),
  SUPPORT_HISTORY_LIMIT: z.coerce.number().int().positive().max(20).default(6),
  SUPPORT_CONVERSATION_TTL_SECONDS: z.coerce.number().int().positive().default(1800),
  SUPPORT_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  SUPPORT_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(30),
  SUPPORT_PAYMENT_DELAY_MINUTES: z.coerce.number().int().finite().positive().default(10),
  SUPPORT_PREP_DELAY_MINUTES: z.coerce.number().int().finite().positive().default(25),
  SUPPORT_ASSIGNMENT_DELAY_MINUTES: z.coerce.number().int().finite().positive().default(5),
  SUPPORT_PICKUP_DELAY_MINUTES: z.coerce.number().int().finite().positive().default(10),
  SUPPORT_TRAVEL_DELAY_MINUTES: z.coerce.number().int().finite().positive().default(30),
  SUPPORT_STALE_GPS_WARNING_SECONDS: z.coerce.number().int().finite().positive().default(180),
}).superRefine((data, ctx) => {
  if (data.AI_PROVIDER !== 'fallback' && data.AI_API_KEY.trim().length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['AI_API_KEY'],
      message: `AI_API_KEY is required when AI_PROVIDER is "${data.AI_PROVIDER}"`,
    });
  }

  if (data.NODE_ENV === 'production') {
    if (
      data.JWT_SECRET.trim().length === 0 ||
      data.JWT_SECRET === DEFAULT_DEV_JWT_SECRET
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET must be set to a strong non-default secret in production',
      });
    }

    if (
      data.PAYMENT_WEBHOOK_SECRET.trim().length === 0 ||
      data.PAYMENT_WEBHOOK_SECRET === DEFAULT_DEV_WEBHOOK_SECRET
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_WEBHOOK_SECRET'],
        message:
          'PAYMENT_WEBHOOK_SECRET must be set to a non-default secret in production',
      });
    }

    const corsOrigin = data.CORS_ORIGIN.trim();
    if (corsOrigin.length === 0 || corsOrigin === '*') {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGIN'],
        message:
          'CORS_ORIGIN must specify an explicit origin (not "*") in production',
      });
    }
  }
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${formatted}`);
  }
  return parsed.data;
}

export const env: Env = loadEnv();
