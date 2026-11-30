import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

vi.mock('../../src/config/env', () => ({
  config: {
    trustProxy: false,
    rateLimit: { ipMaxPer15Min: 1000, userMaxPer15Min: 1000 },
    maps: { requestsPerMinutePerUser: 3, dailyGoogleCallsPerUser: 50, dailyGoogleCallsTotal: 2000 },
    googleMaps: { apiKey: '' },
  },
}));

vi.mock('../../src/config/supabase', () => ({
  supabase: {
    auth: {
      getClaims: async (token: string) => (token.startsWith('token-')
        ? {
          data: {
            claims: { sub: token.replace('token-', 'user-'), email: 'rider@example.com', role: 'authenticated' },
            header: { alg: 'ES256', kid: 'key-1', typ: 'JWT' },
            signature: new Uint8Array(64),
          },
          error: null,
        }
        : { data: null, error: new Error('bad token') }),
    },
  },
  supabaseAdmin: { from: vi.fn() },
}));

vi.mock('../../src/services/placeSearch.service', () => ({
  placeSearchService: {
    getSuggestions: vi.fn(),
    getPlaceLocation: vi.fn(),
    lookupAddress: vi.fn(),
  },
}));

import mapsRoutes from '../../src/routes/maps.routes';
import { placeSearchService } from '../../src/services/placeSearch.service';

let server: Server;
let baseUrl: string;

beforeEach(async () => {
  vi.mocked(placeSearchService.getSuggestions).mockResolvedValue({ suggestions: [], limited: false });
  vi.mocked(placeSearchService.getPlaceLocation).mockResolvedValue({
    location: { latitude: 23.8, longitude: 90.4 },
    limited: false,
  });
  vi.mocked(placeSearchService.lookupAddress).mockResolvedValue({
    address: { name: 'Banani', address: 'Road 11, Banani, Dhaka' },
    source: 'google',
    limited: false,
  });

  const app = express();
  app.use('/api/maps', mapsRoutes);
  server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/maps`;
});

afterEach(async () => {
  vi.clearAllMocks();
  await new Promise((resolve) => server.close(resolve));
});

const asUser = (user: string) => ({ headers: { Authorization: `Bearer token-${user}` } });

describe('/api/maps', () => {
  it('requires login', async () => {
    const response = await fetch(`${baseUrl}/suggestions?q=banani`);

    expect(response.status).toBe(401);
    expect(placeSearchService.getSuggestions).not.toHaveBeenCalled();
  });

  it('returns suggestions for the signed-in user', async () => {
    const response = await fetch(`${baseUrl}/suggestions?q=banani&lat=23.8&lng=90.4`, asUser('search'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: { suggestions: [], limited: false } });
    expect(placeSearchService.getSuggestions).toHaveBeenCalledWith('user-search', 'banani', {
      latitude: 23.8,
      longitude: 90.4,
    });
  });

  it('returns a place location', async () => {
    const response = await fetch(`${baseUrl}/places/ChIJbanani11/location`, asUser('location'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { location: { latitude: 23.8, longitude: 90.4 }, limited: false },
    });
    expect(placeSearchService.getPlaceLocation).toHaveBeenCalledWith('user-location', 'ChIJbanani11');
  });

  it('looks up an address', async () => {
    const response = await fetch(`${baseUrl}/address?lat=23.7937&lng=90.4066`, asUser('address'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { address: { name: 'Banani', address: 'Road 11, Banani, Dhaka' }, source: 'google' },
    });
    expect(placeSearchService.lookupAddress).toHaveBeenCalledWith('user-address', {
      latitude: 23.7937,
      longitude: 90.4066,
    });
  });

  it('rejects bad coordinates and place ids', async () => {
    expect((await fetch(`${baseUrl}/address?lat=200&lng=90`, asUser('bad'))).status).toBe(400);
    expect((await fetch(`${baseUrl}/places/not%20a%20place/location`, asUser('bad'))).status).toBe(400);
  });

  it('rate-limits each user separately', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await fetch(`${baseUrl}/suggestions?q=a`, asUser('busy'))).status).toBe(200);
    }
    expect((await fetch(`${baseUrl}/suggestions?q=a`, asUser('busy'))).status).toBe(429);

    expect((await fetch(`${baseUrl}/suggestions?q=a`, asUser('calm'))).status).toBe(200);
  });
});
