/**
 * Priyo Sathi on the matching engine: an invite goes only to a friend whose
 * trip fits the pool on real roads, and accepting follows the join path -
 * the profile decides the gender, the match runs before the ride exists, and
 * a pool that changed under the lock leaves no ride behind.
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

import { priyoSathiService } from '../../src/services/priyoSathi.service';
import { priyoSathiController } from '../../src/controllers/priyoSathi.controller';
import { googleMapsService } from '../../src/services/googleMaps.service';
import { logger } from '../../src/utils/logger';
import { fakeSupabase as db } from './helpers/fakeSupabase';
import { member, NOW, PLACES, poolRow, T1, T5 } from './helpers/matchingFixtures';

const FRIEND = 'user-a';
const JOINER = 'user-new';

function setUp() {
  db.tables.pools = [poolRow('pool-1', [member('ride-a', FRIEND)])];
  db.tables.rides = [
    { id: 'ride-a', user_id: FRIEND, pool_id: 'pool-1', status: 'PENDING', vehicle_type: 'CAR', gender_restriction: 'ANY', created_at: NOW.toISOString() },
    // The companion's own trip, which the invite check reads.
    {
      id: 'ride-companion', user_id: JOINER, pool_id: null, status: 'CREATING_POOL', created_at: NOW.toISOString(),
      pickup_lat: PLACES.farmgate.latitude, pickup_lng: PLACES.farmgate.longitude,
      dropoff_lat: PLACES.motijheel.latitude, dropoff_lng: PLACES.motijheel.longitude,
    },
  ];
  db.tables.priyo_sathi = [{ id: 'ps-1', user_id: FRIEND, companion_id: JOINER, status: 'ACCEPTED' }];
  db.tables.users = [{ id: JOINER, gender: 'MALE', full_name: 'Joiner' }];
  db.rpcResults.atomic_join_pool = {
    data: { success: true, member_id: 'member-9', current_passengers: 2, pool_status: 'WAITING_FOR_RIDERS' },
  };
}

function mockResponse() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

async function accept(body: Record<string, unknown>) {
  const req = { user: { id: JOINER }, params: { rideId: 'ride-a' }, body } as unknown as AuthRequest;
  const res = mockResponse();
  const next = vi.fn();
  await priyoSathiController.acceptRideInvite(req, res as unknown as Response, next as unknown as NextFunction);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
}

const TRIP = {
  pickup_lat: PLACES.farmgate.latitude,
  pickup_lng: PLACES.farmgate.longitude,
  pickup_address: 'Farmgate',
  dropoff_lat: PLACES.motijheel.latitude,
  dropoff_lng: PLACES.motijheel.longitude,
  dropoff_address: 'Motijheel',
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  db.reset();
  h.getTable.mockReset();
  vi.clearAllMocks();
  vi.spyOn(logger, 'info').mockImplementation(() => logger);
  vi.spyOn(logger, 'warn').mockImplementation(() => logger);
  vi.spyOn(googleMapsService, 'isTrafficCheckAvailable').mockReturnValue(false);
  setUp();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Priyo Sathi invite eligibility', () => {
  it('invites a friend whose trip fits the pool on the roads', async () => {
    h.getTable.mockResolvedValue(T1);

    expect(await priyoSathiService.isCompanionEligibleForInvite(FRIEND, JOINER, 'pool-1')).toEqual({ eligible: true });
  });

  it('refuses a nearby friend whose trip would cost the riders too much time', async () => {
    h.getTable.mockResolvedValue(T5);

    const eligibility = await priyoSathiService.isCompanionEligibleForInvite(FRIEND, JOINER, 'pool-1');

    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toContain('EXCESSIVE_RIDER_DELAY');
  });
});

describe('Priyo Sathi accept', () => {
  it('ignores a female-only request from a profile that is not female', async () => {
    h.getTable.mockResolvedValue(T1);

    const { res } = await accept({ ...TRIP, gender_restriction: 'FEMALE_ONLY' });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.writesTo('rides', 'insert')[0].values).toMatchObject({ gender_restriction: 'ANY' });
  });

  // An empty string or null must not become 0, a real place off the coast of Africa.
  it.each([['not-a-number'], [''], ['   '], [null], [true]])(
    'answers 400 to the coordinate %j, before any road check, and creates no ride',
    async (value) => {
      h.getTable.mockResolvedValue(T1);

      const { res } = await accept({ ...TRIP, pickup_lat: value });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(h.getTable).not.toHaveBeenCalled();
      expect(db.writesTo('rides', 'insert')).toEqual([]);
    }
  );

  it('accepts coordinates sent as numeric strings', async () => {
    h.getTable.mockResolvedValue(T1);

    const { res } = await accept({ ...TRIP, pickup_lat: String(PLACES.farmgate.latitude), pickup_lng: ` ${PLACES.farmgate.longitude} ` });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.writesTo('rides', 'insert')[0].values).toMatchObject({
      pickup_lat: PLACES.farmgate.latitude,
      pickup_lng: PLACES.farmgate.longitude,
    });
  });

  it('creates no ride when the match fails', async () => {
    h.getTable.mockResolvedValue(T5);

    const { res, body } = await accept(TRIP);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.error).toMatchObject({ code: 'ROUTE_NOT_COMPATIBLE', reason: 'EXCESSIVE_RIDER_DELAY' });
    expect(db.writesTo('rides', 'insert')).toEqual([]);
  });

  it('deletes the new ride and answers 400 POOL_CHANGED when the pool changed under the lock', async () => {
    h.getTable.mockResolvedValue(T1);
    db.rpcResults.atomic_join_pool = { error: { message: 'POOL_CHANGED: The pool changed while you were joining' } };

    const { res, body } = await accept(TRIP);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.error.code).toBe('POOL_CHANGED');
    const [deleted] = db.writesTo('rides', 'delete');
    expect(deleted.filters).toContainEqual({ method: 'eq', args: ['id', 'rides-1'] });
  });

  it('saves the planned stop order with the new ride id', async () => {
    h.getTable.mockResolvedValue(T1);

    await accept(TRIP);

    expect(db.rpcCalls[0].args).toMatchObject({
      p_ride_id: 'rides-1',
      p_join_window_seconds: 40,
      p_stop_order: [
        { ride_id: 'ride-a', type: 'PICKUP' },
        { ride_id: 'rides-1', type: 'PICKUP' },
        { ride_id: 'rides-1', type: 'DROPOFF' },
        { ride_id: 'ride-a', type: 'DROPOFF' },
      ],
    });
  });
});
