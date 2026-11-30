/**
 * Stop progress on the stored order: the driver marks each pickup and
 * drop-off through mark_pool_stop_done, and the answer names the next stop.
 * Starting the trip moves the pool only; each ride starts at its own pickup.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Response } from 'express';
import type { AuthRequest } from '../../src/middleware/auth';

vi.mock('../../src/config/supabase', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase');
  return { supabase: fakeSupabase.client, supabaseAdmin: fakeSupabase.client };
});

import { driverController } from '../../src/controllers/driver.controller';
import { fakeSupabase as db } from './helpers/fakeSupabase';
import { member, PLACES, poolRow, secondsAgo } from './helpers/matchingFixtures';

const RIDE_A = { ...member('ride-a', 'user-a'), joinedAt: secondsAgo(9) };
const RIDE_B = { ...member('ride-b', 'user-b', PLACES.farmgate, PLACES.motijheel), joinedAt: secondsAgo(4) };

function mockResponse() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

async function call(handler: 'markPickup' | 'markDropoff' | 'startRide' | 'getActivePool', passengerId?: string) {
  const req = { user: { id: 'driver-1' }, params: { passengerId } } as unknown as AuthRequest;
  const res = mockResponse();
  const next = vi.fn();
  await driverController[handler](req, res as unknown as Response, next as unknown as NextFunction);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
}

beforeEach(() => {
  db.reset();
  // As the table looks once ride-a's pickup is recorded.
  db.tables.pools = [
    poolRow('pool-1', [RIDE_A, RIDE_B], {
      status: 'STARTED',
      driver_id: 'driver-1',
      current_passengers: 2,
      stop_order: [
        { ride_id: 'ride-a', type: 'PICKUP', done_at: secondsAgo(1) },
        { ride_id: 'ride-b', type: 'PICKUP' },
        { ride_id: 'ride-b', type: 'DROPOFF' },
        { ride_id: 'ride-a', type: 'DROPOFF' },
      ],
    }),
  ];
  db.rpcResults.mark_pool_stop_done = { data: { success: true, pool_status: 'STARTED' } };
});

describe('POST /api/driver/pickup/:passengerId', () => {
  it("records the pickup on the rider's own ride and names the next stop", async () => {
    const { res, body } = await call('markPickup', 'user-a');

    expect(db.rpcCalls).toEqual([
      { name: 'mark_pool_stop_done', args: { p_pool_id: 'pool-1', p_driver_id: 'driver-1', p_ride_id: 'ride-a', p_type: 'PICKUP' } },
    ]);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.data).toMatchObject({
      passenger_id: 'user-a',
      ride_id: 'ride-a',
      status: 'PICKED_UP',
      pool_status: 'STARTED',
      next_stop: { order: 2, rideId: 'ride-b', type: 'PICKUP', location: PLACES.farmgate },
      all_passengers_dropped: false,
    });
  });

  it('answers 404 NO_ACTIVE_POOL when the driver has no trip in progress', async () => {
    db.tables.pools = [];

    const { res, body } = await call('markPickup', 'user-a');

    expect(res.status).toHaveBeenCalledWith(404);
    expect(body.error.code).toBe('NO_ACTIVE_POOL');
    expect(db.rpcCalls).toEqual([]);
  });

  it('answers 404 RIDE_NOT_FOUND for someone not riding in the pool', async () => {
    const { res, body } = await call('markPickup', 'stranger');

    expect(res.status).toHaveBeenCalledWith(404);
    expect(body.error.code).toBe('RIDE_NOT_FOUND');
  });

  it('passes a database error on instead of answering that there is no trip', async () => {
    db.readErrors.pools = { message: 'connection reset' };

    const { res, next } = await call('markPickup', 'user-a');

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'connection reset' }));
    expect(res.status).not.toHaveBeenCalled();
    expect(db.rpcCalls).toEqual([]);
  });
});

describe('POST /api/driver/pools/:poolId/accept', () => {
  // atomic_accept_pool answers success:false (not an error) when another driver won.
  it('answers 409 to a driver who lost the race, and leaves them free', async () => {
    db.tables.pools = [poolRow('pool-2', [RIDE_A, RIDE_B], { status: 'WAITING_FOR_DRIVER', current_passengers: 2 })];
    db.tables.vehicle_locations = [{ driver_id: 'driver-1', vehicle_id: 'veh-1', is_active: true }];
    db.tables.vehicles = [{ id: 'veh-1', vehicle_type: 'CAR' }];
    db.rpcResults.atomic_accept_pool = { data: { success: false, reason: 'ALREADY_ASSIGNED', message: 'Pool is no longer available' } };
    const req = { user: { id: 'driver-1' }, params: { poolId: 'pool-2' } } as unknown as AuthRequest;
    const res = mockResponse();
    const next = vi.fn();

    await driverController.acceptPool(req, res as unknown as Response, next as unknown as NextFunction);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].error.code).toBe('POOL_ALREADY_ASSIGNED');
    expect(db.writesTo('driver_sessions')).toEqual([]);
    expect(db.writesTo('vehicle_locations')).toEqual([]);
  });
});

describe('GET /api/driver/active-pool', () => {
  // The trip screen reloads its stops when this changes: a rider leaving or a
  // stop being marked done both touch the pool row.
  it("includes the pool's updated_at", async () => {
    db.tables.pools[0].updated_at = secondsAgo(2);

    const { res, body } = await call('getActivePool');

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.data.active_pool).toMatchObject({ id: 'pool-1', updated_at: secondsAgo(2) });
  });
});

describe('POST /api/driver/dropoff/:passengerId', () => {
  it('answers 409 PICKUP_NOT_DONE for a drop-off before the pickup', async () => {
    db.rpcResults.mark_pool_stop_done = { error: { message: 'PICKUP_NOT_DONE: Pick the rider up before dropping them off' } };

    const { res, body } = await call('markDropoff', 'user-b');

    expect(res.status).toHaveBeenCalledWith(409);
    expect(body.error.code).toBe('PICKUP_NOT_DONE');
  });
});

describe('POST /api/driver/ride/start', () => {
  it('starts the pool and leaves every ride to its own pickup', async () => {
    db.tables.pools[0].status = 'READY_TO_START';

    const { res } = await call('startRide');

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.writesTo('pools', 'update')).toContainEqual(expect.objectContaining({ values: expect.objectContaining({ status: 'STARTED' }) }));
    expect(db.writesTo('rides')).toEqual([]);
  });
});
