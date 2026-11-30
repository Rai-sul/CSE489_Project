import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pool search on the insertion engine: the database filters, the H3 corridor
 * shortlist, one OSRM table per candidate, ranking, the result cards and the
 * search log line.
 *
 * Supabase is an in-memory fake that applies the filters the service sends,
 * so an excluded pool proves the filter exists. OSRM is mocked with the
 * hand-built tables in helpers/matchingFixtures.
 */

const h = vi.hoisted(() => ({ getTable: vi.fn() }));

vi.mock('../../src/config/supabase', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase');
  return { supabase: fakeSupabase.client, supabaseAdmin: fakeSupabase.client };
});

vi.mock('../../src/services/osrm.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/osrm.service')>();
  return { ...actual, osrmService: { getTable: h.getTable } };
});

import {
  InvalidCoordinatesError,
  PinNotRoutableError,
  PoolMatchingService,
  PoolSearchInput,
} from '../../src/services/poolMatching.service';
import { OsrmNoSegmentError, OsrmUnavailableError } from '../../src/services/osrm.service';
import { NEW_RIDER_ID } from '../../src/utils/stopOrder';
import { config } from '../../src/config/env';
import { logger } from '../../src/utils/logger';
import { googleMapsService } from '../../src/services/googleMaps.service';
import { memoryCacheService } from '../../src/services/memoryCache.service';
import { Location, TrafficLeg } from '../../src/types';
import { fakeSupabase as db } from './helpers/fakeSupabase';
import {
  candidate,
  emptyTable,
  isAt,
  member,
  NOW,
  PLACES,
  poolRow,
  secondsAgo,
  T1,
  T2,
  T4,
  T5,
  withNullCell,
} from './helpers/matchingFixtures';

const RIDER: PoolSearchInput = {
  userId: 'rider-user',
  pickup: PLACES.farmgate,
  dropoff: PLACES.motijheel,
  vehicleType: 'CAR',
  genderRestriction: 'ANY',
};

// ============================================
// TESTS
// ============================================

describe('PoolMatchingService', () => {
  const service = new PoolMatchingService();
  const originalCandidates = config.matching.osrmCandidates;
  const originalFinalists = config.matching.googleFinalists;
  const originalTrafficCheck = config.matching.trafficCheck;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    db.reset();
    h.getTable.mockReset();
    config.matching.osrmCandidates = 8;
    config.matching.googleFinalists = 5;
    vi.spyOn(logger, 'info').mockImplementation(() => logger);
    vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    // Google stays off unless a test turns it on, as on the live server today.
    vi.spyOn(googleMapsService, 'isTrafficCheckAvailable').mockReturnValue(false);
    vi.spyOn(googleMapsService, 'computeLegDurations').mockResolvedValue(null);
    // Traffic results are cached in memory between search and join.
    vi.stubEnv('MVP_MODE', 'true');
    memoryCacheService.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    config.matching.osrmCandidates = originalCandidates;
    config.matching.googleFinalists = originalFinalists;
    config.matching.trafficCheck = originalTrafficCheck;
  });

  describe('basic filters', () => {
    it('asks the database for pools that are not deleted', async () => {
      db.tables.pools = [
        poolRow('pool-live', [member('ride-a', 'user-a')]),
        poolRow('pool-deleted', [member('ride-b', 'user-b')], { deleted_at: secondsAgo(5) }),
      ];
      h.getTable.mockResolvedValue(T1);

      const response = await service.searchPools(RIDER);

      expect(db.calls).toContainEqual({ table: 'pools', method: 'is', args: ['deleted_at', null] });
      expect(response.matches.map((m) => m.poolId)).toEqual(['pool-live']);
    });

    it('drops expired, full, own, driven, already-joined and female-only pools before OSRM', async () => {
      db.tables.pools = [
        poolRow('pool-ok', [member('ride-a', 'user-a')]),
        poolRow('pool-expired', [member('ride-b', 'user-b')], { created_at: secondsAgo(41) }),
        poolRow('pool-full', [member('ride-c1', 'user-c1'), member('ride-c2', 'user-c2'), member('ride-c3', 'user-c3')]),
        // The rider created this pool, then left it: only the creator filter catches it.
        poolRow('pool-own', [{ ...member('ride-d1', 'rider-user'), leftAt: secondsAgo(5) }, member('ride-d2', 'user-d2')], {
          creator_user_id: 'rider-user',
        }),
        poolRow('pool-driven', [member('ride-e', 'user-e')], { status: 'WAITING_FOR_DRIVER', driver_id: 'rider-user' }),
        poolRow('pool-joined', [member('ride-f1', 'user-f1'), member('ride-f2', 'rider-user')]),
        poolRow('pool-female', [member('ride-g', 'user-g')], { gender_restriction: 'FEMALE_ONLY' }),
      ];
      h.getTable.mockResolvedValue(T1);

      const response = await service.searchPools(RIDER);

      expect(response.matches.map((m) => m.poolId)).toEqual(['pool-ok']);
      expect(h.getTable).toHaveBeenCalledTimes(1);
    });

    it('never offers again a pool the rider left: a rider joins a pool only once', async () => {
      db.tables.pools = [
        poolRow('pool-ok', [member('ride-a', 'user-a')]),
        poolRow('pool-left', [member('ride-b', 'user-b'), { ...member('ride-old', 'rider-user'), leftAt: secondsAgo(5) }]),
      ];
      h.getTable.mockResolvedValue(T1);

      const response = await service.searchPools(RIDER);

      expect(response.matches.map((m) => m.poolId)).toEqual(['pool-ok']);
      expect(h.getTable).toHaveBeenCalledTimes(1);
    });

    it('shows a female-only rider female-only pools only', async () => {
      db.tables.pools = [
        poolRow('pool-any', [member('ride-a', 'user-a')]),
        poolRow('pool-female', [member('ride-b', 'user-b')], { gender_restriction: 'FEMALE_ONLY' }),
      ];
      h.getTable.mockResolvedValue(T1);

      const response = await service.searchPools({ ...RIDER, genderRestriction: 'FEMALE_ONLY' });

      expect(response.matches.map((m) => m.poolId)).toEqual(['pool-female']);
    });

    it('treats the 40 s lookup window as closed at 40 s for an instant pool gathering riders', () => {
      const instant = { is_advance: false, status: 'WAITING_FOR_RIDERS' as const };

      expect(service.isWithinSearchWindow({ ...instant, created_at: secondsAgo(39) }, NOW)).toBe(true);
      expect(service.isWithinSearchWindow({ ...instant, created_at: secondsAgo(40) }, NOW)).toBe(false);
      expect(service.isWithinSearchWindow({ ...instant, status: 'WAITING_FOR_DRIVER', created_at: secondsAgo(600) }, NOW)).toBe(true);
    });
  });

  describe('shortlist', () => {
    it('keeps a Farmgate rider on a Mirpur 10 → Motijheel pool', () => {
      const pools = [candidate('pool-a', [member('ride-a', 'user-a', PLACES.mirpur10, PLACES.motijheel)])];

      expect(service.shortlist(pools, PLACES.farmgate, PLACES.motijheel).map((c) => c.pool.id)).toEqual(['pool-a']);
    });

    it('drops a pool whose trip stays in Uttara', () => {
      const pools = [candidate('pool-uttara', [member('ride-a', 'user-a', PLACES.uttara3, PLACES.uttara13)])];

      expect(service.shortlist(pools, PLACES.farmgate, PLACES.motijheel)).toEqual([]);
    });

    it('sends the closest pools first, and no more than osrmCandidates', () => {
      config.matching.osrmCandidates = 2;
      // Grid distance (res 7) from Farmgate + Motijheel to each trip line: 3, 0, 1.
      const pools = [
        candidate('pool-far', [member('ride-a', 'user-a', PLACES.gabtoli, PLACES.dhanmondi)]),
        candidate('pool-near', [member('ride-b', 'user-b', PLACES.mirpur10, PLACES.motijheel)]),
        candidate('pool-mid', [member('ride-c', 'user-c', PLACES.banani, PLACES.shahbag)]),
      ];

      expect(service.shortlist(pools, PLACES.farmgate, PLACES.motijheel).map((c) => c.pool.id)).toEqual(['pool-near', 'pool-mid']);
    });
  });

  describe('road check', () => {
    it('asks OSRM once per candidate, with the members in join order before the rider', async () => {
      const early = { ...member('ride-early', 'user-early', PLACES.mirpur10, PLACES.motijheel), joinedAt: secondsAgo(9) };
      const late = { ...member('ride-late', 'user-late', PLACES.banani, PLACES.shahbag), joinedAt: secondsAgo(3) };
      db.tables.pools = [
        poolRow('pool-two', [late, early]),
        poolRow('pool-one', [member('ride-solo', 'user-solo')]),
      ];
      h.getTable.mockImplementation(async (points: Location[]) => emptyTable(points.length));

      await service.searchPools(RIDER);

      expect(h.getTable).toHaveBeenCalledTimes(2);
      expect(h.getTable).toHaveBeenCalledWith(
        [PLACES.mirpur10, PLACES.motijheel, PLACES.banani, PLACES.shahbag, PLACES.farmgate, PLACES.motijheel],
        'CAR'
      );
      expect(h.getTable).toHaveBeenCalledWith([PLACES.mirpur10, PLACES.motijheel, PLACES.farmgate, PLACES.motijheel], 'CAR');
    });

    it('keeps at most 4 OSRM requests in flight', async () => {
      db.tables.pools = Array.from({ length: 6 }, (_, i) => poolRow(`pool-${i}`, [member(`ride-${i}`, `user-${i}`)]));
      let inFlight = 0;
      let peak = 0;
      h.getTable.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return T1;
      });

      await service.searchPools(RIDER);

      expect(h.getTable).toHaveBeenCalledTimes(6);
      expect(peak).toBe(4);
    });

    it('answers a single pool with the base limits, the order and the OSRM legs', async () => {
      h.getTable.mockResolvedValue(T1);
      const pool = candidate('pool-a', [member('ride-a', 'user-a')]);

      const outcome = await service.matchPool(pool, { rideId: NEW_RIDER_ID, pickup: PLACES.farmgate, dropoff: PLACES.motijheel }, {
        now: NOW,
        google: 'off',
      });

      expect(outcome.result.valid).toBe(true);
      expect(outcome.result.stopOrder).toEqual([
        { rideId: 'ride-a', type: 'PICKUP' },
        { rideId: NEW_RIDER_ID, type: 'PICKUP' },
        { rideId: NEW_RIDER_ID, type: 'DROPOFF' },
        { rideId: 'ride-a', type: 'DROPOFF' },
      ]);
      expect(outcome.ruleSet).toBe('base');
      expect(outcome.osrmTotals).toEqual({ distanceMeters: 12000, durationSeconds: 1200 });
      expect(outcome.osrmLegSeconds).toEqual([300, 600, 300]);
      expect(outcome.googleLegSeconds).toBeNull();
      expect(outcome.result.trafficChecked).toBe(false);
    });

    it('never shows a pool that passes only the looser screen', async () => {
      db.tables.pools = [poolRow('pool-a', [member('ride-a', 'user-a')])];
      h.getTable.mockResolvedValue(T5);

      const response = await service.searchPools(RIDER);

      expect(response.matches).toEqual([]);
      expect(response.analytics.incompatibleReasons.EXCESSIVE_RIDER_DELAY).toBe(1);
    });
  });

  describe('failures', () => {
    it('rejects a pool with no road route between two of its stops', async () => {
      h.getTable.mockResolvedValue(withNullCell(T1, 2, 3));
      const pool = candidate('pool-a', [member('ride-a', 'user-a')]);

      const outcome = await service.matchPool(pool, { rideId: NEW_RIDER_ID, pickup: PLACES.farmgate, dropoff: PLACES.motijheel }, {
        now: NOW,
        google: 'off',
      });

      expect(outcome.result.valid).toBe(false);
      expect(outcome.result.rejectionReason).toBe('NO_ROAD_ROUTE');
    });

    it('reports routing as unavailable, with no matches, when OSRM is down', async () => {
      db.tables.pools = [poolRow('pool-a', [member('ride-a', 'user-a')])];
      h.getTable.mockRejectedValue(new OsrmUnavailableError());

      const response = await service.searchPools(RIDER);

      expect(response.routingUnavailable).toBe(true);
      expect(response.matches).toEqual([]);
      expect(response.hasMatches).toBe(false);
    });

    it("asks the rider to move the pin when OSRM finds no road near the rider's pin", async () => {
      db.tables.pools = [poolRow('pool-a', [member('ride-a', 'user-a')])];
      h.getTable.mockRejectedValue(new OsrmNoSegmentError('Could not find a matching segment for coordinate 2', 2));

      await expect(service.searchPools(RIDER)).rejects.toBeInstanceOf(PinNotRoutableError);
    });

    it("counts a pool as NO_ROAD_ROUTE when OSRM finds no road near a member's pin", async () => {
      db.tables.pools = [
        poolRow('pool-bad', [member('ride-a', 'user-a')]),
        poolRow('pool-good', [member('ride-b', 'user-b', PLACES.banani, PLACES.shahbag)]),
      ];
      h.getTable.mockImplementation(async (points: Location[]) => {
        if (isAt(points[0], PLACES.mirpur10)) throw new OsrmNoSegmentError('Could not find a matching segment for coordinate 1', 1);
        return T1;
      });

      const response = await service.searchPools(RIDER);

      expect(response.matches.map((m) => m.poolId)).toEqual(['pool-good']);
      expect(response.analytics.incompatibleReasons.NO_ROAD_ROUTE).toBe(1);
    });

    it('rejects NaN coordinates before calling OSRM', async () => {
      db.tables.pools = [poolRow('pool-a', [member('ride-a', 'user-a')])];
      const badPickup = { latitude: Number.NaN, longitude: 90.39 };

      await expect(service.searchPools({ ...RIDER, pickup: badPickup })).rejects.toBeInstanceOf(InvalidCoordinatesError);
      await expect(
        service.matchPool(candidate('pool-a', [member('ride-a', 'user-a')]), { rideId: NEW_RIDER_ID, pickup: badPickup, dropoff: PLACES.motijheel }, {
          now: NOW,
          google: 'off',
        })
      ).rejects.toBeInstanceOf(InvalidCoordinatesError);
      expect(h.getTable).not.toHaveBeenCalled();
    });
  });

  describe('results', () => {
    it('ranks pools by the driving they add', async () => {
      db.tables.pools = [
        poolRow('pool-a', [member('ride-a', 'user-a')]),
        poolRow('pool-b', [member('ride-b', 'user-b', PLACES.banani, PLACES.shahbag)]),
      ];
      // pool-a adds 2000 m (T2), pool-b adds nothing (T1).
      h.getTable.mockImplementation(async (points: Location[]) => (isAt(points[0], PLACES.mirpur10) ? T2 : T1));

      const response = await service.searchPools(RIDER);

      expect(response.matches.map((m) => m.poolId)).toEqual(['pool-b', 'pool-a']);
    });

    it('describes each pool with numbers the server worked out, and no other rider ids', async () => {
      db.tables.pools = [poolRow('pool-a', [member('ride-a', 'user-a')])];
      h.getTable.mockResolvedValue(T4);

      const response = await service.searchPools(RIDER);

      expect(response.matches).toEqual([
        {
          poolId: 'pool-a',
          isAdvance: false,
          currentPassengers: 1,
          maxPassengers: 3,
          seatsLeft: 2,
          yourExtraMinutes: 3,
          yourTripMinutes: 23,
          yourPickupStop: 1,
          stopCount: 4,
          trafficChecked: false,
        },
      ]);
      expect(JSON.stringify(response.matches)).not.toContain('ride-a');
      expect(response.hasMatches).toBe(true);
      expect(response.totalPoolsFound).toBe(1);
      expect(response.routingUnavailable).toBe(false);
    });

    it('logs one search line with the observability fields and no coordinates or ids', async () => {
      db.tables.pools = [poolRow('pool-a', [member('ride-a', 'user-a')])];
      h.getTable.mockResolvedValue(T1);

      await service.searchPools(RIDER);

      // winston's overloads hide the (message, meta) form from vi.mocked.
      const calls = vi.mocked(logger.info).mock.calls as unknown as Array<[string, Record<string, unknown>]>;
      const lines = calls.filter(([message]) => message === '[Match] search');
      expect(lines).toHaveLength(1);
      const fields = lines[0][1];
      expect(Object.keys(fields)).toEqual(
        expect.arrayContaining([
          'basic_filter_rejections',
          'h3_candidate_count',
          'osrm_latency_ms',
          'osrm_rejections',
          'insertion_ms',
          'google_requests',
          'google_latency_ms',
          'google_failures',
          'google_rejections',
          'valid_pool_count',
          'final_join_conflicts',
          'rejection_reason_counts',
          'rule_set',
          'finalists',
        ])
      );
      expect(fields.valid_pool_count).toBe(1);
      expect(fields.h3_candidate_count).toBe(1);
      expect(fields.rule_set).toBe('base');
      expect(fields.finalists).toEqual([{ osrm_leg_seconds: [300, 600, 300], google_leg_seconds: null }]);

      const text = JSON.stringify(fields);
      for (const secret of ['rider-user', 'user-a', 'ride-a', 'pool-a', '23.75', '90.38', 'latitude']) {
        expect(text).not.toContain(secret);
      }
    });
  });

  describe('final check without Google', () => {
    // T2 with a longer but no slower road to the rider: it adds 4700 m, more
    // than T5's 4100 m, and stays inside the base delay limit that T5 breaks.
    const T6 = { durations: T2.durations, distances: T2.distances.map((row, i) => row.map((cell, j) => (i === 0 && j === 2 ? 6100 : cell))) };

    // With Google off the final check is free, so a valid pool ranked below
    // the finalists must not be lost behind ones that fail it.
    it('checks every screened pool, then shows the best googleFinalists', async () => {
      config.matching.googleFinalists = 1;
      db.tables.pools = [
        poolRow('pool-a', [member('ride-a', 'user-a')]),
        poolRow('pool-b', [member('ride-b', 'user-b', PLACES.banani, PLACES.shahbag)]),
      ];
      h.getTable.mockImplementation(async (points: Location[]) => (isAt(points[0], PLACES.mirpur10) ? T5 : T6));

      const response = await service.searchPools(RIDER);

      expect(response.matches.map((m) => m.poolId)).toEqual(['pool-b']);
    });
  });

  describe('Google traffic check', () => {
    const rider = { rideId: NEW_RIDER_ID, pickup: PLACES.farmgate, dropoff: PLACES.motijheel };
    // T1's frozen order is ride-a ↑, you ↑, you ↓, ride-a ↓.
    const T1_STOPS = [PLACES.mirpur10, PLACES.farmgate, PLACES.motijheel, PLACES.motijheel];
    const legs = (...seconds: number[]): TrafficLeg[] =>
      seconds.map((durationSeconds) => ({ durationSeconds, staticDurationSeconds: durationSeconds, distanceMeters: 1000 }));

    beforeEach(() => {
      vi.mocked(googleMapsService.isTrafficCheckAvailable).mockReturnValue(true);
    });

    it('asks Google once per finalist, for the frozen order only', async () => {
      config.matching.googleFinalists = 2;
      db.tables.pools = ['pool-a', 'pool-b', 'pool-c'].map((id) => poolRow(id, [member(`ride-${id}`, `user-${id}`)]));
      h.getTable.mockResolvedValue(T1);
      // 20 % slower than OSRM on every leg: nobody's extra time changes.
      vi.mocked(googleMapsService.computeLegDurations).mockResolvedValue(legs(360, 720, 360));

      const response = await service.searchPools(RIDER);

      expect(googleMapsService.computeLegDurations).toHaveBeenCalledTimes(2);
      expect(googleMapsService.computeLegDurations).toHaveBeenCalledWith(T1_STOPS);
      expect(response.matches).toHaveLength(2);
      expect(response.matches[0]).toMatchObject({ trafficChecked: true, yourExtraMinutes: 0, yourTripMinutes: 12 });
    });

    it('falls back to OSRM and the base limits when Google fails', async () => {
      db.tables.pools = [poolRow('pool-a', [member('ride-a', 'user-a')])];
      h.getTable.mockResolvedValue(T1);

      const response = await service.searchPools(RIDER);

      expect(googleMapsService.computeLegDurations).toHaveBeenCalledTimes(1);
      expect(response.matches).toEqual([expect.objectContaining({ poolId: 'pool-a', trafficChecked: false })]);
      const calls = vi.mocked(logger.info).mock.calls as unknown as Array<[string, Record<string, unknown>]>;
      expect(calls.find(([message]) => message === '[Match] search')?.[1]).toMatchObject({
        rule_set: 'base',
        google_requests: 1,
        google_failures: 1,
      });
    });

    it('makes no call while Google is backing off, or with the traffic check switched off', async () => {
      db.tables.pools = [poolRow('pool-a', [member('ride-a', 'user-a')])];
      h.getTable.mockResolvedValue(T1);

      vi.mocked(googleMapsService.isTrafficCheckAvailable).mockReturnValue(false);
      const backingOff = await service.searchPools(RIDER);

      vi.mocked(googleMapsService.isTrafficCheckAvailable).mockReturnValue(true);
      config.matching.trafficCheck = false;
      const switchedOff = await service.searchPools(RIDER);

      expect(googleMapsService.computeLegDurations).not.toHaveBeenCalled();
      expect(backingOff.matches[0].trafficChecked).toBe(false);
      expect(switchedOff.matches[0].trafficChecked).toBe(false);
    });

    it('rejects a frozen order that is too slow in traffic', async () => {
      h.getTable.mockResolvedValue(T2);
      // Order ride-a ↑, you ↑, you ↓, ride-a ↓. Google: 2100 s against 1400 s on
      // OSRM, so solo times scale by 1.5. You: 1400 s in the car against 1050 s
      // alone, +350 s, over min(420, 25 % of 1050).
      vi.mocked(googleMapsService.computeLegDurations).mockResolvedValue(legs(400, 1400, 300));

      const outcome = await service.matchPool(candidate('pool-a', [member('ride-a', 'user-a')]), rider, { now: NOW, google: 'fetch' });

      expect(outcome.result).toMatchObject({ valid: false, rejectionReason: 'EXCESSIVE_RIDER_DELAY', trafficChecked: true });
      expect(outcome.googleLegSeconds).toEqual([400, 1400, 300]);
    });

    it('asks Google every time when googleReuseSeconds is 0', async () => {
      const original = config.matching.googleReuseSeconds;
      config.matching.googleReuseSeconds = 0;
      h.getTable.mockResolvedValue(T1);
      vi.mocked(googleMapsService.computeLegDurations).mockResolvedValue(legs(360, 720, 360));
      const pool = candidate('pool-a', [member('ride-a', 'user-a')]);

      await service.matchPool(pool, rider, { google: 'fetch' });
      await service.matchPool(pool, rider, { google: 'fetch' });

      config.matching.googleReuseSeconds = original;
      expect(googleMapsService.computeLegDurations).toHaveBeenCalledTimes(2);
    });

    it('reuses a traffic result for the same order for googleReuseSeconds, then asks again', async () => {
      h.getTable.mockResolvedValue(T1);
      vi.mocked(googleMapsService.computeLegDurations).mockResolvedValue(legs(360, 720, 360));
      const pool = candidate('pool-a', [member('ride-a', 'user-a')]);

      const searched = await service.matchPool(pool, rider, { google: 'fetch' });
      const joined = await service.matchPool(pool, rider, { google: 'fetch' });
      expect(googleMapsService.computeLegDurations).toHaveBeenCalledTimes(1);
      expect(joined.result.trafficChecked).toBe(true);
      expect(joined.googleLegSeconds).toEqual(searched.googleLegSeconds);

      vi.setSystemTime(new Date(NOW.getTime() + (config.matching.googleReuseSeconds + 1) * 1000));
      await service.matchPool(pool, rider, { google: 'fetch' });
      expect(googleMapsService.computeLegDurations).toHaveBeenCalledTimes(2);
    });

    it('asks again when the best order has changed since the cached check', async () => {
      vi.mocked(googleMapsService.computeLegDurations).mockResolvedValue(legs(360, 720, 360));
      const pool = candidate('pool-a', [member('ride-a', 'user-a')]);

      h.getTable.mockResolvedValueOnce(T1);
      await service.matchPool(pool, rider, { google: 'fetch' });
      // T4 on the same stops: now you are picked up first.
      h.getTable.mockResolvedValueOnce(T4);
      await service.matchPool(pool, rider, { google: 'fetch' });

      expect(googleMapsService.computeLegDurations).toHaveBeenCalledTimes(2);
    });

    it('never calls Google for a preview: it reuses a cached result or stays on OSRM', async () => {
      h.getTable.mockResolvedValue(T1);
      vi.mocked(googleMapsService.computeLegDurations).mockResolvedValue(legs(360, 720, 360));
      const pool = candidate('pool-a', [member('ride-a', 'user-a')]);

      const cold = await service.matchPool(pool, rider, { google: 'reuse-only' });
      expect(googleMapsService.computeLegDurations).not.toHaveBeenCalled();
      expect(cold.result.trafficChecked).toBe(false);

      await service.matchPool(pool, rider, { google: 'fetch' });
      const warm = await service.matchPool(pool, rider, { google: 'reuse-only' });
      expect(googleMapsService.computeLegDurations).toHaveBeenCalledTimes(1);
      expect(warm.result.trafficChecked).toBe(true);
    });
  });

  describe('loadCandidate', () => {
    it('loads the pool with its active members in join order', async () => {
      db.tables.pools = [
        poolRow('pool-a', [
          { ...member('ride-late', 'user-late', PLACES.banani, PLACES.shahbag), joinedAt: secondsAgo(2) },
          { ...member('ride-gone', 'user-gone'), leftAt: secondsAgo(1) },
          { ...member('ride-early', 'user-early'), joinedAt: secondsAgo(8) },
        ]),
      ];

      const loaded = await service.loadCandidate('pool-a');

      expect(loaded?.pool.id).toBe('pool-a');
      expect(loaded?.members.map((m) => m.rideId)).toEqual(['ride-early', 'ride-late']);
      expect(loaded?.members[1]).toMatchObject({ userId: 'user-late', pickup: PLACES.banani, dropoff: PLACES.shahbag });
      expect(await service.loadCandidate('pool-missing')).toBeNull();
    });
  });
});
