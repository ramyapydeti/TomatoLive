import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  haversineDistanceMeters,
  isValidCoordinates,
  parseDispatchRadiiKm,
} from '../../src/common/utils/geo';

describe('Geo utilities unit tests', () => {
  it('validates coordinates accurately', () => {
    assert.equal(isValidCoordinates(16.5, 80.6), true);
    assert.equal(isValidCoordinates(-90, -180), true);
    assert.equal(isValidCoordinates(90, 180), true);
    assert.equal(isValidCoordinates(91, 80.6), false);
    assert.equal(isValidCoordinates(16.5, -181), false);
    assert.equal(isValidCoordinates(Number.NaN, 80.6), false);
  });

  it('computes haversine distance close to expected meters', () => {
    const dist = haversineDistanceMeters(16.5, 80.6, 16.509, 80.6);
    assert.ok(dist > 950 && dist < 1050, `Expected ~1000m, got ${dist}`);
  });

  it('parses and sorts dispatch radii km', () => {
    assert.deepEqual(parseDispatchRadiiKm('12, 3, 6, 3'), [3, 6, 12]);
    assert.deepEqual(parseDispatchRadiiKm(''), [3, 6, 12]);
  });
});
