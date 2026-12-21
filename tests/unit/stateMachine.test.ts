import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isValidOrderTransition } from '../../src/modules/orders/stateMachine';
import {
  canonicalJsonStringify,
  computeWebhookSignature,
  parseSignatureHeader,
  sha256Hex,
  verifyWebhookSignature,
} from '../../src/common/utils/crypto';

describe('Order state machine unit tests', () => {
  it('allows valid forward and cancellation transitions', () => {
    assert.equal(isValidOrderTransition('PLACED', 'ACCEPTED'), true);
    assert.equal(isValidOrderTransition('PLACED', 'CANCELLED'), true);
    assert.equal(isValidOrderTransition('ACCEPTED', 'READY'), true);
    assert.equal(isValidOrderTransition('ACCEPTED', 'CANCELLED'), true);
    assert.equal(isValidOrderTransition('READY', 'PICKED_UP'), true);
    assert.equal(isValidOrderTransition('READY', 'CANCELLED'), true);
    assert.equal(isValidOrderTransition('PICKED_UP', 'DELIVERED'), true);
  });

  it('rejects illegal transitions', () => {
    assert.equal(isValidOrderTransition('PLACED', 'READY'), false);
    assert.equal(isValidOrderTransition('PLACED', 'DELIVERED'), false);
    assert.equal(isValidOrderTransition('ACCEPTED', 'DELIVERED'), false);
    assert.equal(isValidOrderTransition('PICKED_UP', 'CANCELLED'), false);
    assert.equal(isValidOrderTransition('DELIVERED', 'CANCELLED'), false);
    assert.equal(isValidOrderTransition('CANCELLED', 'ACCEPTED'), false);
  });
});

describe('Crypto utilities unit tests', () => {
  it('canonicalJsonStringify ignores key ordering', () => {
    const a = canonicalJsonStringify({ b: 2, a: { y: 1, x: 3 } });
    const b = canonicalJsonStringify({ a: { x: 3, y: 1 }, b: 2 });
    assert.equal(a, b);
    assert.equal(sha256Hex(a), sha256Hex(b));
  });

  it('verifies valid HMAC webhook signature and rejects tampered body', () => {
    const secret = 'test-webhook-secret';
    const ts = 1700000000;
    const raw = Buffer.from('{"id":"evt_1","type":"payment.succeeded"}');
    const sig = computeWebhookSignature(secret, ts, raw);
    const parsed = parseSignatureHeader(`t=${ts},v1=${sig}`);

    assert.ok(parsed);
    assert.equal(parsed.timestamp, ts);
    assert.equal(verifyWebhookSignature(secret, ts, raw, parsed.signature), true);
    assert.equal(
      verifyWebhookSignature(secret, ts, Buffer.from('{"id":"evt_2"}'), parsed.signature),
      false,
    );
  });
});
