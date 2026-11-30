/**
 * POST /api/pools/:poolId/join on the matching engine, and the creator's
 * stops saved by POST /api/pools.
 *
 * A join trusts nothing from the search: it re-checks the filters, re-runs
 * the match on the ride row's own coordinates, then asks atomic_join_pool to
 * save the planned stop order under the pool's row lock. Supabase is the
 * in-memory fake and OSRM is mocked with the hand-built tables.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Response } from 'express';
import type { AuthRequest } from '../../src/middleware/auth';

const h = vi.hoisted(() => ({
  getTable: vi.fn(),
  lookupTime: { startLookupTimer: vi.fn(), handleMemberJoined: vi.fn() },
  notifications: { sendPushNotification: vi.fn(), sendPoolFoundNotification: vi.fn() },
}));

vi.mock('../../src/config/supabase', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase');
  return { supabase: fakeSupabase.client, supabaseAdmin: fakeSupabase.client };
});

vi.mock('../../src/services/osrm.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/osrm.service')>();
  return { ...actual, osrmService: { getTable: h.getTable } };
});

vi.mock('../../src/services/lookupTime.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/lookupTime.service')>();
  return { ...actual, lookupTimeService: h.lookupTime };
});

vi.mock('../../src/services/notification.service', () => ({ notificationService: h.notifications }));

import { poolController } from '../../src/controllers/pool.controller';
import { penaltyService } from '../../src/services/penalty.service';
import { rideEstimationService } from '../../src/services/rideEstimation.service';
import { OsrmUnavailableError } from '../../src/services/osrm.service';
import { googleMapsService } from '../../src/services/googleMaps.service';
import { logger } from '../../src/utils/logger';
import { fakeSupabase as db } from './helpers/fakeSupabase';
import { member, MemberSpec, NOW, PLACES, poolRow, secondsAgo, T1, T5 } from './helpers/matchingFixtures';

const JOINER = 'user-new';

const RIDE = {
  id: 'ride-new',
  user_id: JOINER,
  pool_id: null,
  booking_type: 'INSTANT',
  vehicle_type: 'CAR',
  gender_restriction: 'ANY',
  status: 'CREATING_POOL',
  pickup_lat: PLACES.farmgate.latitude,
  pickup_lng: PLACES.farmgate.longitude,
  pickup_address: 'Farmgate',
  dropoff_lat: PLACES.motijheel.latitude,
  dropoff_lng: PLACES.motijheel.longitude,
  dropoff_address: 'Motijheel',
  distance_km: 4,
};

// T1 puts the joiner inside ride-a's trip: ride-a ↑, joiner ↑, joiner ↓, ride-a ↓.
const PLANNED_ORDER = [
  { ride_id: 'ride-a', type: 'PICKUP' },
  { ride_id: 'ride-new', type: 'PICKUP' },
  { ride_id: 'ride-new', type: 'DROPOFF' },
  { ride_id: 'ride-a', type: 'DROPOFF' },
];

interface Setup {
  pool?: Record<string, unknown>;
  ride?: Record<string, unknown>;
  members?: MemberSpec[];
  users?: Array<Record<string, unknown>>;
}

function setUp({ pool = {}, ride = {}, members = [member('ride-a', 'user-a')], users = [] }: Setup = {}) {
  db.tables.rides = [{ ...RIDE, ...ride }];
  db.tables.pools = [poolRow('pool-1', members, pool)];
  db.tables.users = users;
  db.rpcResults.atomic_join_pool = {
    data: { success: true, member_id: 'member-9', current_passengers: members.length + 1, pool_status: 'WAITING_FOR_RIDERS' },
  };
}

function mockResponse() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

async function join() {
  const req = { user: { id: JOINER }, params: { poolId: 'pool-1' }, body: { ride_id: 'ride-new' } } as unknown as AuthRequest;
  const res = mockResponse();
  const next = vi.fn();
  await poolController.joinPool(req, res as unknown as Response, next as unknown as NextFunction);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
}

describe('POST /api/pools/:poolId/join', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    db.reset();
    h.getTable.mockReset();
    vi.clearAllMocks();
    vi.spyOn(penaltyService, 'isUserInCooldown').mockResolvedValue({ inCooldown: false, endsAt: null, remainingSeconds: 0 });
    vi.spyOn(logger, 'info').mockImplementation(() => logger);
    vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    // The traffic check has its own tests; with it off, any fetch here would be the fare asking Google.
    vi.spyOn(googleMapsService, 'isTrafficCheckAvailable').mockReturnValue(false);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('no network in unit tests');
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('saves the planned stop order, with the real ride id, under the 40 s window', async () => {
    setUp();
    h.getTable.mockResolvedValue(T1);

    const { res, next, body } = await join();

    expect(next).not.toHaveBeenCalled();
    expect(db.rpcCalls).toEqual([
      {
        name: 'atomic_join_pool',
        args: {
          p_pool_id: 'pool-1',
          p_user_id: JOINER,
          p_ride_id: 'ride-new',
          p_stop_order: PLANNED_ORDER,
          p_join_window_seconds: 40,
        },
      },
    ]);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.data).toMatchObject({
      pool_id: 'pool-1',
      member_id: 'member-9',
      current_passengers: 2,
      stop_order: PLANNED_ORDER,
      your_extra_minutes: 0,
      traffic_checked: false,
    });
  });

  it("prices the pool from the match's road totals, without asking Google", async () => {
    setUp();
    h.getTable.mockResolvedValue(T1);

    const { body } = await join();

    // 12 km, 20 min, 2 riders by car: 50 + 12 × 15 + 20 × 2 = 270, less 25 % (68) = 202, ÷ 2 = 101.
    expect(body.data.fare_per_person).toBe(101);
    expect(db.writesTo('pools', 'update')).toContainEqual(
      expect.objectContaining({ values: expect.objectContaining({ fare_per_person: 101 }) })
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('answers 400 POOL_CHANGED when the pool changed under the lock', async () => {
    setUp();
    h.getTable.mockResolvedValue(T1);
    db.rpcResults.atomic_join_pool = { error: { message: 'POOL_CHANGED: The pool changed while you were joining' } };

    const { res, body } = await join();

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.error).toEqual({ code: 'POOL_CHANGED', message: 'The pool changed while you were joining. Pick a pool again.' });
    expect(db.writesTo('pools', 'update')).toEqual([]);
  });

  it.each([
    ['a pool still gathering riders after 41 s', 'POOL_NO_LONGER_JOINABLE', { pool: { created_at: secondsAgo(41) } }],
    ['a pool whose trip has started', 'POOL_NO_LONGER_JOINABLE', { pool: { status: 'STARTED' } }],
    ['an advance pool outside its active range', 'POOL_NO_LONGER_ACTIVE', { pool: { is_advance: true, status: 'SCHEDULED' } }],
    ['a full pool', 'POOL_FULL', { members: [member('ride-a', 'user-a'), member('ride-b', 'user-b'), member('ride-c', 'user-c')] }],
    ['a ride for another vehicle', 'VEHICLE_TYPE_MISMATCH', { ride: { vehicle_type: 'CNG' } }],
    ['a female-only pool when the profile is not female', 'GENDER_NOT_COMPATIBLE', { pool: { gender_restriction: 'FEMALE_ONLY' }, users: [{ id: JOINER, gender: 'MALE' }] }],
    ['a mixed pool for a female-only ride', 'GENDER_NOT_COMPATIBLE', { ride: { gender_restriction: 'FEMALE_ONLY' } }],
    ['a rider already in the pool', 'ALREADY_IN_POOL', { members: [member('ride-a', 'user-a'), member('ride-old', JOINER)] }],
  ])('refuses %s with 400 %s before any OSRM call', async (_label, code, setup) => {
    setUp(setup as Setup);
    h.getTable.mockResolvedValue(T1);

    const { res, body } = await join();

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.error.code).toBe(code);
    expect(h.getTable).not.toHaveBeenCalled();
    expect(db.rpcCalls).toEqual([]);
  });

  // The app retries a join whose answer it never got (timeout, 5xx); the first
  // attempt may have gone through, and a refusal would make the app cancel a
  // ride that is in the pool.
  it('answers a repeated join that already went through as joined, without joining again', async () => {
    setUp({ ride: { pool_id: 'pool-1' }, members: [member('ride-a', 'user-a'), member('ride-new', JOINER)] });
    h.getTable.mockResolvedValue(T1);

    const { res, body } = await join();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.data).toMatchObject({ pool_id: 'pool-1', already_joined: true });
    expect(db.rpcCalls).toEqual([]);
    expect(h.getTable).not.toHaveBeenCalled();
  });

  it('refuses a pool the match rejects, and says why', async () => {
    setUp();
    h.getTable.mockResolvedValue(T5);

    const { res, body } = await join();

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.error).toMatchObject({ code: 'ROUTE_NOT_COMPATIBLE', reason: 'EXCESSIVE_RIDER_DELAY' });
    expect(db.rpcCalls).toEqual([]);
  });

  it('answers 503 ROUTING_UNAVAILABLE when OSRM is down', async () => {
    setUp();
    h.getTable.mockRejectedValue(new OsrmUnavailableError());

    const { res, body } = await join();

    expect(res.status).toHaveBeenCalledWith(503);
    expect(body.error.code).toBe('ROUTING_UNAVAILABLE');
    expect(db.rpcCalls).toEqual([]);
  });

  it('logs one join line that counts the conflict, with no coordinates or ids', async () => {
    setUp();
    h.getTable.mockResolvedValue(T1);
    db.rpcResults.atomic_join_pool = { error: { message: 'POOL_CHANGED: The pool changed while you were joining' } };

    await join();

    const calls = vi.mocked(logger.info).mock.calls as unknown as Array<[string, Record<string, unknown>]>;
    const lines = calls.filter(([message]) => message === '[Match] join');
    expect(lines).toHaveLength(1);
    expect(lines[0][1]).toMatchObject({ final_join_conflicts: 1, rule_set: 'base' });
    const text = JSON.stringify(lines[0][1]);
    for (const secret of [JOINER, 'user-a', 'ride-new', 'ride-a', 'pool-1', '23.75', '90.38']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('POST /api/pools', () => {
  beforeEach(() => {
    db.reset();
    vi.clearAllMocks();
    vi.spyOn(penaltyService, 'isUserInCooldown').mockResolvedValue({ inCooldown: false, endsAt: null, remainingSeconds: 0 });
    vi.spyOn(rideEstimationService, 'getRideEstimate').mockResolvedValue({
      distanceKm: 9,
      durationMinutes: 25,
      fareEstimates: { with2Passengers: 120 },
    } as any);
    vi.spyOn(logger, 'info').mockImplementation(() => logger);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("saves the creator's pickup and drop-off as the pool's stop order", async () => {
    const req = {
      user: { id: 'user-creator' },
      body: {
        pickup_lat: PLACES.mirpur10.latitude,
        pickup_lng: PLACES.mirpur10.longitude,
        pickup_address: 'Mirpur 10',
        destination_lat: PLACES.motijheel.latitude,
        destination_lng: PLACES.motijheel.longitude,
        destination_address: 'Motijheel',
        vehicle_type: 'CAR',
      },
    } as unknown as AuthRequest;
    const res = mockResponse();
    const next = vi.fn();

    await poolController.createPool(req, res as unknown as Response, next as unknown as NextFunction);

    expect(next).not.toHaveBeenCalled();
    // The fake numbers inserted rows in order: the creator's ride is rides-1.
    expect(db.writesTo('pools', 'insert')[0].values).toMatchObject({
      stop_order: [
        { ride_id: 'rides-1', type: 'PICKUP' },
        { ride_id: 'rides-1', type: 'DROPOFF' },
      ],
    });
  });
});
