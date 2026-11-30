/**
 * GET /api/pools/search: how the controller answers the matcher's outcomes.
 *
 * A pin OSRM cannot reach needs its own answer ("move the pin"), and a search
 * that could not check the roads must say so rather than look empty.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Response } from 'express';
import type { AuthRequest } from '../../src/middleware/auth';

const h = vi.hoisted(() => ({ searchPools: vi.fn() }));

vi.mock('../../src/config/supabase', () => ({
  supabase: { from: vi.fn() },
  supabaseAdmin: { from: vi.fn(), rpc: vi.fn() },
}));

vi.mock('../../src/services/poolMatching.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/poolMatching.service')>();
  return { ...actual, poolMatchingService: { searchPools: h.searchPools } };
});

import { poolController } from '../../src/controllers/pool.controller';
import { InvalidCoordinatesError, PinNotRoutableError } from '../../src/services/poolMatching.service';

const QUERY = {
  pickup_lat: '23.757502',
  pickup_lng: '90.389992',
  dropoff_lat: '23.733',
  dropoff_lng: '90.4172',
  vehicle_type: 'CAR',
};

function mockResponse() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

async function search() {
  const req = { user: { id: 'user-1' }, query: { ...QUERY } } as unknown as AuthRequest;
  const res = mockResponse();
  const next = vi.fn();
  await poolController.searchPools(req, res as unknown as Response, next as unknown as NextFunction);
  return { res, next };
}

const emptyResult = {
  matches: [],
  alternatives: [],
  analytics: { totalPoolsChecked: 0, destinationHexagonsSearched: 0, pickupHexagonsSearched: 0, incompatibleReasons: {}, searchRadius: 2 },
  metadata: { hasNearbyPools: false },
  hasMatches: false,
  totalPoolsFound: 0,
  routingUnavailable: false,
};

describe('GET /api/pools/search', () => {
  beforeEach(() => {
    h.searchPools.mockReset();
  });

  it("searches with the rider's parsed trip and profile-checked gender", async () => {
    h.searchPools.mockResolvedValue(emptyResult);

    await search();

    expect(h.searchPools).toHaveBeenCalledWith({
      userId: 'user-1',
      pickup: { latitude: 23.757502, longitude: 90.389992 },
      dropoff: { latitude: 23.733, longitude: 90.4172 },
      vehicleType: 'CAR',
      genderRestriction: 'ANY',
    });
  });

  it('tells the app when the roads could not be checked', async () => {
    h.searchPools.mockResolvedValue({ ...emptyResult, routingUnavailable: true });

    const { res } = await search();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ pools: [], routing_unavailable: true }) })
    );
  });

  it('answers 422 PIN_NOT_ROUTABLE when no road is near the pin', async () => {
    h.searchPools.mockRejectedValue(new PinNotRoutableError());

    const { res, next } = await search();

    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.objectContaining({ code: 'PIN_NOT_ROUTABLE' }) })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('answers 400 INVALID_COORDINATES for coordinates that are not numbers', async () => {
    h.searchPools.mockRejectedValue(new InvalidCoordinatesError());

    const { res, next } = await search();

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.objectContaining({ code: 'INVALID_COORDINATES' }) })
    );
    expect(next).not.toHaveBeenCalled();
  });
});
