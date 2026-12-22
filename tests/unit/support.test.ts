import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv } from '../../src/config/env';
import {
  FallbackSupportProvider,
  generateWithSafeFallback,
  SupportAiProvider,
} from '../../src/modules/support/support.provider';
import { findLastReferencedOrderId } from '../../src/modules/support/support.memory';

describe('Phase 6 support unit tests', () => {
  it('rejects non-fallback AI_PROVIDER when AI_API_KEY is missing', () => {
    assert.throws(
      () =>
        loadEnv({
          AI_PROVIDER: 'gemini',
          AI_API_KEY: '',
        }),
      /AI_API_KEY/,
    );
    assert.throws(
      () =>
        loadEnv({
          AI_PROVIDER: 'openai',
          AI_API_KEY: '   ',
        }),
      /AI_API_KEY/,
    );
  });

  it('accepts valid fallback config and non-fallback config with key', () => {
    const fb = loadEnv({ AI_PROVIDER: 'fallback', AI_API_KEY: '' });
    assert.equal(fb.AI_PROVIDER, 'fallback');

    const gem = loadEnv({ AI_PROVIDER: 'gemini', AI_API_KEY: 'dummy-test-key' });
    assert.equal(gem.AI_PROVIDER, 'gemini');
  });

  it('falls back safely when external AI provider fails', async () => {
    const failingProvider: SupportAiProvider = {
      name: 'gemini',
      async generate() {
        throw new Error('Provider returned HTTP 401');
      },
    };

    const result = await generateWithSafeFallback(failingProvider, {
      message: 'Where is my order?',
      history: [],
      facts: { order_id: 'o-1', status: 'READY' },
      fallbackAnswer: 'Order o-1 is currently READY.',
      timeoutMs: 1000,
    });

    assert.equal(result.provider, 'fallback');
    assert.equal(result.used_fallback, true);
    assert.equal(result.answer, 'Order o-1 is currently READY.');
  });

  it('FallbackSupportProvider returns deterministic DB-grounded answer without pretending to be an LLM', async () => {
    const fb = new FallbackSupportProvider();
    const out = await fb.generate({
      message: 'Where is my order?',
      history: [],
      facts: {},
      fallbackAnswer: 'Order 123 is PLACED.',
      timeoutMs: 1000,
    });
    assert.equal(out.provider, 'fallback');
    assert.equal(out.used_fallback, false);
    assert.equal(out.answer, 'Order 123 is PLACED.');
  });

  it('findLastReferencedOrderId picks the most recent order reference', () => {
    const id = findLastReferencedOrderId([
      { role: 'user', content: 'hi', order_id: 'old-id', timestamp: '2026-01-01T00:00:00Z' },
      { role: 'assistant', content: 'ok', order_id: 'new-id', timestamp: '2026-01-01T00:00:01Z' },
      { role: 'user', content: 'thanks', order_id: null, timestamp: '2026-01-01T00:00:02Z' },
    ]);
    assert.equal(id, 'new-id');
  });
});
