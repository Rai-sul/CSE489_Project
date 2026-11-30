import { describe, it, expect } from 'vitest';
import { findBestOrder, NEW_RIDER_ID, resolveRules } from '../../src/utils/stopOrder';
import { parseMatchingConfig } from '../../src/config/matching';
import { LegTable } from '../../src/types';
import fixture from '../fixtures/osrm/dhaka-cases.json';

/**
 * Real Dhaka road tables, recorded once from OSRM with
 * scripts/record-osrm-fixtures.ts and replayed here. The old matcher got all
 * three wrong: it joined the first two and refused the third.
 */

const rules = resolveRules(parseMatchingConfig({}), new Date('2026-09-27T12:00:00Z'), 'osrm-final').rules;

describe('Dhaka matching cases on recorded road tables', () => {
  it.each(fixture.cases.map((c) => [c.name, c.expect, c.table as LegTable] as const))(
    '%s: %s',
    (_name, expected, table) => {
      const result = findBestOrder(
        [{ rideId: 'EXISTING', pickup: 0, dropoff: 1 }],
        { rideId: NEW_RIDER_ID, pickup: 2, dropoff: 3 },
        table,
        rules
      );
      expect(result.valid).toBe(expected === 'accept');
    }
  );
});
