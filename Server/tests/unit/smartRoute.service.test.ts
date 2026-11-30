/**
 * smartRouteService: the stored trip. A pool's stop order as pools.stop_order
 * keeps it (or the default order when none fits), each stop's place and
 * progress, and the road totals along it from OSRM. OSRM is asked in join
 * order - the layout the join's own match used - and a failure gives null,
 * never a guess.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ getTable: vi.fn() }));

vi.mock('../../src/config/supabase', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase');
  return { supabase: fakeSupabase.client, supabaseAdmin: fakeSupabase.client };
});

vi.mock('../../src/services/osrm.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/osrm.service')>();
  return { ...actual, osrmService: { getTable: h.getTable } };
});

import { NotPoolMemberError, smartRouteService } from '../../src/services/smartRoute.service';
import { OsrmUnavailableError } from '../../src/services/osrm.service';
import { logger } from '../../src/utils/logger';
import { fakeSupabase as db } from './helpers/fakeSupabase';
import { member, PLACES, poolRow, secondsAgo, T1, withNullCell } from './helpers/matchingFixtures';

// ride-a joined first, so the table is [a↑, a↓, b↑, b↓] and T1 applies.
// Addresses as the riders typed them.
const RIDE_A = {
  ...member('ride-a', 'user-a', PLACES.mirpur10, PLACES.motijheel),
  joinedAt: secondsAgo(9),
  pickupAddress: 'Mirpur 10 Roundabout, Dhaka',
  dropoffAddress: 'Motijheel',
};
const RIDE_B = {
  ...member('ride-b', 'user-b', PLACES.farmgate, PLACES.motijheel),
  joinedAt: secondsAgo(4),
  pickupAddress: 'Farmgate',
  dropoffAddress: 'Motijheel',
};

const STORED_ORDER = [
  { ride_id: 'ride-a', type: 'PICKUP', done_at: secondsAgo(2) },
  { ride_id: 'ride-b', type: 'PICKUP' },
  { ride_id: 'ride-b', type: 'DROPOFF' },
  { ride_id: 'ride-a', type: 'DROPOFF' },
];

function setPool(overrides: Record<string, unknown> = {}, members = [RIDE_A, RIDE_B]) {
  db.tables.pools = [poolRow('pool-1', members, { status: 'STARTED', driver_id: 'driver-1', stop_order: STORED_ORDER, ...overrides })];
}

beforeEach(() => {
  db.reset();
  h.getTable.mockReset();
  vi.spyOn(logger, 'warn').mockImplementation(() => logger);
});

describe('smartRouteService.getStoredRoute', () => {
  it('lists the stops in the stored order, with who, where, done flags and the next stop', async () => {
    setPool();

    const route = await smartRouteService.getStoredRoute('pool-1', 'user-b');

    expect(route).toEqual({
      poolId: 'pool-1',
      poolStatus: 'STARTED',
      nextStopOrder: 2,
      totals: null,
      stops: [
        {
          order: 1, rideId: 'ride-a', userId: 'user-a', type: 'PICKUP', name: 'Mirpur 10 Roundabout',
          address: 'Mirpur 10 Roundabout, Dhaka', location: PLACES.mirpur10, done: true, isCurrentUser: false,
        },
        {
          order: 2, rideId: 'ride-b', userId: 'user-b', type: 'PICKUP', name: 'Farmgate',
          address: 'Farmgate', location: PLACES.farmgate, done: false, isCurrentUser: true,
        },
        {
          order: 3, rideId: 'ride-b', userId: 'user-b', type: 'DROPOFF', name: 'Motijheel',
          address: 'Motijheel', location: PLACES.motijheel, done: false, isCurrentUser: true,
        },
        {
          order: 4, rideId: 'ride-a', userId: 'user-a', type: 'DROPOFF', name: 'Motijheel',
          address: 'Motijheel', location: PLACES.motijheel, done: false, isCurrentUser: false,
        },
      ],
    });
  });

  // mark_pool_stop_done reads a broken order the same way, so both agree on what is done.
  it('keeps recorded progress when a malformed stored order gives way to the default one', async () => {
    setPool({
      stop_order: [
        { ride_id: 'ride-a', type: 'PICKUP', done_at: '2026-09-25T05:59:00.000Z' },
        { ride_id: 'ride-b', type: 'SOMEWHERE' },
      ],
    });

    const route = await smartRouteService.getStoredRoute('pool-1', 'user-a');

    expect(route?.stops.map((s) => `${s.rideId}:${s.type}:${s.done}`)).toEqual([
      'ride-a:PICKUP:true',
      'ride-b:PICKUP:false',
      'ride-a:DROPOFF:false',
      'ride-b:DROPOFF:false',
    ]);
  });

  it('uses the default order - pickups by join time, then drop-offs - when none is stored', async () => {
    setPool({ stop_order: null });

    const route = await smartRouteService.getStoredRoute('pool-1', 'user-a');

    expect(route?.stops.map((s) => `${s.rideId}:${s.type}`)).toEqual([
      'ride-a:PICKUP',
      'ride-b:PICKUP',
      'ride-a:DROPOFF',
      'ride-b:DROPOFF',
    ]);
    expect(route?.nextStopOrder).toBe(1);
  });

  it('adds the road totals when asked, and gives null totals when OSRM fails', async () => {
    setPool();
    h.getTable.mockResolvedValueOnce(T1);

    const withTotals = await smartRouteService.getStoredRoute('pool-1', 'user-a', { withTotals: true });
    expect(withTotals?.totals).toEqual({ distanceKm: 12, durationMinutes: 20 });

    h.getTable.mockRejectedValueOnce(new OsrmUnavailableError());
    const withoutRoads = await smartRouteService.getStoredRoute('pool-1', 'user-a', { withTotals: true });
    expect(withoutRoads?.totals).toBeNull();
    expect(withoutRoads?.stops).toHaveLength(4);
  });

  it('shows the trip to its driver', async () => {
    setPool();

    const route = await smartRouteService.getStoredRoute('pool-1', 'driver-1');

    expect(route?.stops.every((s) => !s.isCurrentUser)).toBe(true);
  });

  it('refuses anyone who is neither a member nor the driver', async () => {
    setPool();

    await expect(smartRouteService.getStoredRoute('pool-1', 'stranger')).rejects.toBeInstanceOf(NotPoolMemberError);
  });

  it('refuses a rider who has left the pool', async () => {
    setPool({}, [RIDE_A, { ...RIDE_B, leftAt: secondsAgo(1) }]);

    await expect(smartRouteService.getStoredRoute('pool-1', 'user-b')).rejects.toBeInstanceOf(NotPoolMemberError);
  });

  it('gives null for a pool that does not exist', async () => {
    expect(await smartRouteService.getStoredRoute('pool-missing', 'user-a')).toBeNull();
  });
});

describe('smartRouteService.routeTotals', () => {
  it('totals the road along the stored order, asking OSRM in join order', async () => {
    // Listed newest first: the table must still start with the first joiner.
    setPool({}, [RIDE_B, RIDE_A]);
    h.getTable.mockResolvedValue(T1);

    const totals = await smartRouteService.routeTotals('pool-1');

    // a↑ → b↑ → b↓ → a↓: 300 + 600 + 300 s = 20 min; 3000 + 6000 + 3000 m = 12 km.
    expect(totals).toEqual({ distanceKm: 12, durationMinutes: 20 });
    expect(h.getTable).toHaveBeenCalledWith([PLACES.mirpur10, PLACES.motijheel, PLACES.farmgate, PLACES.motijheel], 'CAR');
  });

  it('uses the default order when none is stored', async () => {
    setPool({ stop_order: null });
    h.getTable.mockResolvedValue(T1);

    // Pickups by join time, then drop-offs: a↑ → b↑ → a↓ → b↓ = 300 + 900 + 420 s = 27 min;
    // 3000 + 9000 + 3600 m = 15.6 km.
    expect(await smartRouteService.routeTotals('pool-1')).toEqual({ distanceKm: 15.6, durationMinutes: 27 });
  });

  it('uses the default order when the stored one no longer fits the members', async () => {
    setPool({ stop_order: [...STORED_ORDER.slice(0, 3), { ride_id: 'ride-gone', type: 'DROPOFF' }] });
    h.getTable.mockResolvedValue(T1);

    expect(await smartRouteService.routeTotals('pool-1')).toEqual({ distanceKm: 15.6, durationMinutes: 27 });
  });

  it('gives null when OSRM is down or a leg has no road', async () => {
    setPool();

    h.getTable.mockRejectedValueOnce(new OsrmUnavailableError());
    expect(await smartRouteService.routeTotals('pool-1')).toBeNull();

    h.getTable.mockResolvedValueOnce(withNullCell(T1, 2, 3));
    expect(await smartRouteService.routeTotals('pool-1')).toBeNull();
  });
});
