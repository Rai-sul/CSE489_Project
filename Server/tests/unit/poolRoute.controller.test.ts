/**
 * The pool's trip as the apps see it: GET /route (members and the driver
 * only), the preview a rider sees before joining, and the navigation link.
 * All read the stored stop order; none draws a route line, and the preview
 * never calls Google.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Response } from 'express';
import type { AuthRequest } from '../../src/middleware/auth';

const h = vi.hoisted(() => ({ getTable: vi.fn() }));

vi.mock('../../src/config/supabase', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase');
  return { supabase: fakeSupabase.client, supabaseAdmin: fakeSupabase.client };
});

vi.mock('../../src/services/osrm.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/osrm.service')>();
  return { ...actual, osrmService: { getTable: h.getTable } };
});

import { poolController } from '../../src/controllers/pool.controller';
import { logger } from '../../src/utils/logger';
import { fakeSupabase as db } from './helpers/fakeSupabase';
import { member, NOW, PLACES, poolRow, secondsAgo, T1 } from './helpers/matchingFixtures';

const RIDE_A = {
  ...member('ride-a', 'user-a', PLACES.mirpur10, PLACES.motijheel),
  pickupAddress: 'Mirpur 10',
  dropoffAddress: 'Motijheel',
};

function mockResponse() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

async function call(
  handler: 'getPoolRoute' | 'previewPool' | 'getNavigationDeepLink',
  userId: string,
  query: Record<string, unknown> = {}
) {
  const req = { user: { id: userId }, params: { poolId: 'pool-1' }, query, validatedQuery: query } as unknown as AuthRequest;
  const res = mockResponse();
  const next = vi.fn();
  await poolController[handler](req, res as unknown as Response, next as unknown as NextFunction);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  db.reset();
  h.getTable.mockReset();
  vi.spyOn(logger, 'info').mockImplementation(() => logger);
  vi.spyOn(logger, 'warn').mockImplementation(() => logger);
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('no network in unit tests');
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('GET /api/pools/:poolId/route', () => {
  beforeEach(() => {
    db.tables.pools = [poolRow('pool-1', [RIDE_A], { status: 'WAITING_FOR_DRIVER' })];
    h.getTable.mockResolvedValue({ durations: [[0, 1200], [1320, 0]], distances: [[0, 12000], [12600, 0]] });
  });

  it("gives a member the stored stops and the road totals", async () => {
    const { res, body } = await call('getPoolRoute', 'user-a');

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.data).toMatchObject({
      poolId: 'pool-1',
      poolStatus: 'WAITING_FOR_DRIVER',
      nextStopOrder: 1,
      totals: { distanceKm: 12, durationMinutes: 20 },
    });
    expect(body.data.stops.map((s: any) => s.type)).toEqual(['PICKUP', 'DROPOFF']);
  });

  it('answers 403 NOT_MEMBER to anyone else', async () => {
    const { res, body } = await call('getPoolRoute', 'stranger');

    expect(res.status).toHaveBeenCalledWith(403);
    expect(body.error.code).toBe('NOT_MEMBER');
  });
});

describe('GET /api/pools/:poolId/preview', () => {
  const QUERY = {
    pickup_lat: PLACES.farmgate.latitude,
    pickup_lng: PLACES.farmgate.longitude,
    pickup_name: 'Farmgate',
    dropoff_lat: PLACES.motijheel.latitude,
    dropoff_lng: PLACES.motijheel.longitude,
    dropoff_name: 'Motijheel',
  };

  beforeEach(() => {
    db.tables.pools = [poolRow('pool-1', [RIDE_A], { created_at: secondsAgo(10) })];
  });

  it('previews on OSRM, without calling Google, when nothing is cached', async () => {
    h.getTable.mockResolvedValue(T1);

    const { res, body } = await call('previewPool', 'viewer', QUERY);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(fetch).not.toHaveBeenCalled();
    // T1: the viewer rides inside ride-a's trip, 600 s with no delay. Two riders,
    // 12 km and 20 min in all: 101 each (see the join test for the sum).
    expect(body.data).toMatchObject({
      poolId: 'pool-1',
      memberCount: 2,
      userEstimate: { fare: 101, durationMinutes: 10, extraMinutes: 0 },
      trafficChecked: false,
    });
    expect(body.data.stops).toEqual([
      { order: 1, rideId: 'ride-a', userId: 'user-a', type: 'PICKUP', name: 'Mirpur 10', address: 'Mirpur 10', location: PLACES.mirpur10, isCurrentUser: false },
      { order: 2, rideId: 'NEW_RIDER', userId: 'viewer', type: 'PICKUP', name: 'Farmgate', address: 'Farmgate', location: PLACES.farmgate, isCurrentUser: true },
      { order: 3, rideId: 'NEW_RIDER', userId: 'viewer', type: 'DROPOFF', name: 'Motijheel', address: 'Motijheel', location: PLACES.motijheel, isCurrentUser: true },
      { order: 4, rideId: 'ride-a', userId: 'user-a', type: 'DROPOFF', name: 'Motijheel', address: 'Motijheel', location: PLACES.motijheel, isCurrentUser: false },
    ]);
    expect(body.data).not.toHaveProperty('route');
  });
});

describe('GET /api/pools/:poolId/navigation-link', () => {
  it('links every stop in the stored order, without calling Google', async () => {
    const RIDE_B = { ...member('ride-b', 'user-b', PLACES.farmgate, PLACES.motijheel), joinedAt: secondsAgo(4) };
    db.tables.pools = [
      poolRow('pool-1', [{ ...RIDE_A, joinedAt: secondsAgo(9) }, RIDE_B], {
        status: 'READY_TO_START',
        driver_id: 'driver-1',
        stop_order: [
          { ride_id: 'ride-a', type: 'PICKUP' },
          { ride_id: 'ride-b', type: 'PICKUP' },
          { ride_id: 'ride-b', type: 'DROPOFF' },
          { ride_id: 'ride-a', type: 'DROPOFF' },
        ],
      }),
    ];

    const { res, body } = await call('getNavigationDeepLink', 'driver-1');

    expect(res.status).toHaveBeenCalledWith(200);
    expect(fetch).not.toHaveBeenCalled();
    expect(body.data.orderedStops.map((s: any) => `${s.rideId}:${s.type}`)).toEqual([
      'ride-a:PICKUP',
      'ride-b:PICKUP',
      'ride-b:DROPOFF',
      'ride-a:DROPOFF',
    ]);
    expect(body.data.nextStop).toMatchObject({ rideId: 'ride-a', type: 'PICKUP' });
    // Old app builds open navigationUrl/platformLinks: they now go to the next stop.
    expect(body.data.navigationUrl).toBe(body.data.links.nextStop.universal);
    expect(body.data.platformLinks).toEqual(body.data.links.nextStop);
    expect(body.data.links.nextStop.android).toMatch(/^google.navigation:q=/);
    expect(new URL(body.data.links.wholeTrip).searchParams.get('origin')).toBeNull();
  });
});
