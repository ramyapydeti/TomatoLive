import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';

describe('Phase 2 baseline', () => {
  const app = createApp();

  it('GET /health returns 200 ok', async () => {
    const res = await request(app).get('/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.equal(res.body.service, 'tomato-live');
    assert.equal(typeof res.body.timestamp, 'string');
  });

  it('GET /docs serves Swagger UI HTML', async () => {
    const res = await request(app).get('/docs/');
    assert.equal(res.status, 200);
    assert.ok(res.headers['content-type'].includes('text/html'));
    assert.ok(res.text.includes('swagger-ui'));
  });

  it('unknown routes return consistent error JSON format', async () => {
    const res = await request(app).get('/api/does-not-exist');
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, {
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found: GET /api/does-not-exist',
      },
    });
  });

  it('loadEnv validates required constraints', () => {
    assert.throws(
      () =>
        loadEnv({
          JWT_SECRET: 'short',
        }),
      /JWT_SECRET/,
    );
  });
});
