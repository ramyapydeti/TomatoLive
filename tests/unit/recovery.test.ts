import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeExhaustedBackoffSeconds } from '../../src/modules/dispatch/dispatch.service';

describe('Phase 8.1 backoff calculation unit tests', () => {
  it('computes exponential backoff capped at maxSeconds', () => {
    assert.equal(computeExhaustedBackoffSeconds(1, 15, 300), 15);
    assert.equal(computeExhaustedBackoffSeconds(2, 15, 300), 30);
    assert.equal(computeExhaustedBackoffSeconds(3, 15, 300), 60);
    assert.equal(computeExhaustedBackoffSeconds(4, 15, 300), 120);
    assert.equal(computeExhaustedBackoffSeconds(5, 15, 300), 240);
    assert.equal(computeExhaustedBackoffSeconds(6, 15, 300), 300);
    assert.equal(computeExhaustedBackoffSeconds(10, 15, 300), 300);
  });

  it('guards against non-positive attempt and base values', () => {
    assert.equal(computeExhaustedBackoffSeconds(0, 15, 300), 15);
    assert.equal(computeExhaustedBackoffSeconds(-2, 0, 60), 1);
  });
});
