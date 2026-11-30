/**
 * PUT /api/drivers/location: a GPS ping is one lookup and one write.
 *
 * Every UPDATE on vehicle_locations is a Realtime event for the riders
 * watching the car, so the H3 indexes must travel inside the single
 * update_vehicle_location() call instead of a second UPDATE.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Response } from 'express';
import type { AuthRequest } from '../../src/middleware/auth';

type Operation = [name: string, args: unknown[]];
interface TableCall {
  table: string;
  operations: Operation[];
}

const fromMock = vi.fn();
const rpcMock = vi.fn();
vi.mock('../../src/config/supabase', () => ({
  supabase: { from: (...args: unknown[]) => fromMock(...args) },
  supabaseAdmin: {
    from: (...args: unknown[]) => fromMock(...args),
    rpc: (...args: unknown[]) => rpcMock(...args),
  },
}));

import { driverController } from '../../src/controllers/driver.controller';

// h3-js cells for 23.8103, 90.4125, derived once by hand and pinned here.
const POINT = { lat: 23.8103, lng: 90.4125 };
const H3_RES8 = '883cf13b05fffff';
const H3_RES9 = '893cf13b04fffff';

let tableCalls: TableCall[];
let activeVehicle: { vehicle_id: string } | null;

// A query builder that records what the controller asked for. Only the
// active-vehicle lookup returns a row; anything else resolves empty.
function recordQuery(table: string) {
  const call: TableCall = { table, operations: [] };
  tableCalls.push(call);
  const result = table === 'vehicle_locations'
    ? { data: activeVehicle, error: activeVehicle ? null : { code: 'PGRST116' } }
    : { data: null, error: null };
  const builder: Record<string, unknown> = {};
  for (const name of ['select', 'eq', 'in', 'update', 'order', 'limit']) {
    builder[name] = (...args: unknown[]) => {
      call.operations.push([name, args]);
      return builder;
    };
  }
  builder.single = async () => {
    call.operations.push(['single', []]);
    return result;
  };
  builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: null, error: null });
  return builder;
}

function mockResponse() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

async function sendPing() {
  const req = { user: { id: 'driver-1' }, body: { ...POINT } } as unknown as AuthRequest;
  const res = mockResponse();
  const next = vi.fn();
  await driverController.updateLocation(req, res as unknown as Response, next as unknown as NextFunction);
  return { res, next };
}

describe('driver location update', () => {
  beforeEach(() => {
    tableCalls = [];
    activeVehicle = { vehicle_id: 'vehicle-1' };
    fromMock.mockReset();
    fromMock.mockImplementation(recordQuery);
    rpcMock.mockReset();
    rpcMock.mockResolvedValue({ data: { success: true }, error: null });
  });

  it('writes the ping and both H3 indexes in one database call', async () => {
    const { res, next } = await sendPing();

    expect(next).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith('update_vehicle_location', expect.objectContaining({
      p_vehicle_id: 'vehicle-1',
      p_latitude: POINT.lat,
      p_longitude: POINT.lng,
      p_h3_index_res8: H3_RES8,
      p_h3_index_res9: H3_RES9,
    }));
    // The only table query is the active-vehicle lookup: no second UPDATE
    // (a second Realtime event) and no active-pool query.
    expect(tableCalls.map((call) => call.table)).toEqual(['vehicle_locations']);
    expect(tableCalls[0].operations.map(([name]) => name)).not.toContain('update');

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].data).toEqual({ lat: POINT.lat, lng: POINT.lng, h3_index: H3_RES9 });
  });

  it('answers 409 when the ping is older than the stored one', async () => {
    rpcMock.mockResolvedValue({ data: { success: false, reason: 'STALE_UPDATE' }, error: null });

    const { res } = await sendPing();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].error.code).toBe('STALE_UPDATE');
  });

  it('answers 404 NOT_ONLINE when the vehicle went offline between lookup and write', async () => {
    rpcMock.mockResolvedValue({ data: { success: false, reason: 'VEHICLE_NOT_FOUND' }, error: null });

    const { res } = await sendPing();

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json.mock.calls[0][0].error.code).toBe('NOT_ONLINE');
  });

  it('answers 404 NOT_ONLINE without writing when the driver has no active vehicle', async () => {
    activeVehicle = null;

    const { res } = await sendPing();

    expect(rpcMock).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json.mock.calls[0][0].error.code).toBe('NOT_ONLINE');
  });

  it('hands database errors to the error middleware', async () => {
    const dbError = { message: 'connection lost' };
    rpcMock.mockResolvedValue({ data: null, error: dbError });

    const { res, next } = await sendPing();

    expect(next).toHaveBeenCalledWith(dbError);
    expect(res.status).not.toHaveBeenCalled();
  });
});
