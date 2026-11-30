import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/supabase', () => ({ supabaseAdmin: { from: vi.fn() } }));
vi.mock('../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { LocalPlace, PlaceSearchService, toLocalPlaces } from '../../src/services/placeSearch.service';
import { MapsQuota } from '../../src/services/mapsQuota.service';

const home: LocalPlace = {
  source: 'saved',
  name: 'Home',
  address: 'House 5, Road 3, Gulshan 1, Dhaka',
  latitude: 23.78,
  longitude: 90.415,
};
const mall: LocalPlace = {
  source: 'recent',
  name: 'Bashundhara City',
  address: 'Bashundhara City, Panthapath, Dhaka',
  latitude: 23.7506,
  longitude: 90.3902,
};

function makeService(options: { local?: LocalPlace[]; perUser?: number; total?: number } = {}) {
  const google = {
    autocomplete: vi.fn().mockResolvedValue([{ placeId: 'ChIJmirpur10', name: 'Mirpur 10', address: 'Dhaka' }]),
    placeLocation: vi.fn().mockResolvedValue({ latitude: 23.8069, longitude: 90.3687 }),
    reverseGeocode: vi.fn().mockResolvedValue({ name: 'Banani', address: 'Road 11, Banani, Dhaka' }),
  };
  const quota = new MapsQuota(() => ({ perUser: options.perUser ?? 10, total: options.total ?? 100 }));
  const service = new PlaceSearchService({
    localPlaces: async () => options.local ?? [home, mall],
    google,
    quota,
  });
  return { service, google };
}

describe('PlaceSearchService.getSuggestions', () => {
  it('lists saved places and recent trips when nothing is typed', async () => {
    const { service, google } = makeService();

    const result = await service.getSuggestions('user-1', '');

    expect(result).toEqual({ suggestions: [home, mall], limited: false });
    expect(google.autocomplete).not.toHaveBeenCalled();
  });

  it('answers from saved places and recent trips first', async () => {
    const { service, google } = makeService();

    const result = await service.getSuggestions('user-1', 'gulshan');

    expect(result.suggestions).toEqual([home]);
    expect(google.autocomplete).not.toHaveBeenCalled();
  });

  it('asks Google only when nothing local matches and 3+ characters are typed', async () => {
    const { service, google } = makeService();
    const near = { latitude: 23.8, longitude: 90.4 };

    const result = await service.getSuggestions('user-1', 'mirpur', near);

    expect(google.autocomplete).toHaveBeenCalledWith('mirpur', near);
    expect(result).toEqual({
      suggestions: [{ source: 'google', placeId: 'ChIJmirpur10', name: 'Mirpur 10', address: 'Dhaka' }],
      limited: false,
    });
  });

  it('does not ask Google for fewer than 3 characters', async () => {
    const { service, google } = makeService();

    const result = await service.getSuggestions('user-1', 'mi');

    expect(result).toEqual({ suggestions: [], limited: false });
    expect(google.autocomplete).not.toHaveBeenCalled();
  });

  it('returns local results only, not an error, once the daily cap is used', async () => {
    const { service, google } = makeService({ perUser: 1 });
    await service.getSuggestions('user-1', 'mirpur');

    const result = await service.getSuggestions('user-1', 'uttara');

    expect(result).toEqual({ suggestions: [], limited: true });
    expect(google.autocomplete).toHaveBeenCalledTimes(1);
  });

  it('falls back to local results when Google fails', async () => {
    const { service, google } = makeService();
    google.autocomplete.mockRejectedValue(new Error('Places autocomplete failed: 500'));

    const result = await service.getSuggestions('user-1', 'mirpur');

    expect(result).toEqual({ suggestions: [], limited: false });
  });
});

describe('PlaceSearchService.getPlaceLocation', () => {
  it('returns the coordinates of a Google suggestion', async () => {
    const { service, google } = makeService();

    const result = await service.getPlaceLocation('user-1', 'ChIJmirpur10');

    expect(google.placeLocation).toHaveBeenCalledWith('ChIJmirpur10');
    expect(result).toEqual({ location: { latitude: 23.8069, longitude: 90.3687 }, limited: false });
  });

  it('counts toward the same daily cap as search', async () => {
    const { service, google } = makeService({ perUser: 1 });
    await service.getSuggestions('user-1', 'mirpur');

    const result = await service.getPlaceLocation('user-1', 'ChIJmirpur10');

    expect(result).toEqual({ location: null, limited: true });
    expect(google.placeLocation).not.toHaveBeenCalled();
  });
});

describe('PlaceSearchService.lookupAddress', () => {
  it('uses a saved place or recent trip within a short walk instead of Google', async () => {
    const { service, google } = makeService();

    // About 30 m from "Home".
    const result = await service.lookupAddress('user-1', { latitude: 23.78025, longitude: 90.41515 });

    expect(result).toEqual({ address: { name: 'Home', address: home.address }, source: 'saved', limited: false });
    expect(google.reverseGeocode).not.toHaveBeenCalled();
  });

  it('asks Google when no saved place or recent trip is nearby', async () => {
    const { service, google } = makeService();
    const point = { latitude: 23.7937, longitude: 90.4066 };

    const result = await service.lookupAddress('user-1', point);

    expect(google.reverseGeocode).toHaveBeenCalledWith(point);
    expect(result).toEqual({
      address: { name: 'Banani', address: 'Road 11, Banani, Dhaka' },
      source: 'google',
      limited: false,
    });
  });

  it('returns no address, not an error, once the daily cap is used', async () => {
    const { service, google } = makeService({ perUser: 0 });

    const result = await service.lookupAddress('user-1', { latitude: 23.7937, longitude: 90.4066 });

    expect(result).toEqual({ address: null, source: null, limited: true });
    expect(google.reverseGeocode).not.toHaveBeenCalled();
  });
});

describe('toLocalPlaces', () => {
  it('puts saved places first, then distinct recent trip places, newest first', () => {
    const places = toLocalPlaces(
      [{ label: 'Home', address: 'House 5, Road 3, Gulshan 1, Dhaka', lat: '23.78000000', lng: '90.41500000' }],
      [
        {
          pickup_address: 'House 5, Road 3, Gulshan 1, Dhaka', pickup_lat: 23.78, pickup_lng: 90.415,
          dropoff_address: 'Bashundhara City, Panthapath, Dhaka', dropoff_lat: 23.7506, dropoff_lng: 90.3902,
        },
        {
          pickup_address: 'Current location', pickup_lat: 23.81, pickup_lng: 90.41,
          dropoff_address: 'bashundhara city, panthapath, dhaka', dropoff_lat: 23.7506, dropoff_lng: 90.3902,
        },
        {
          pickup_address: null, pickup_lat: 23.8, pickup_lng: 90.4,
          dropoff_address: 'Mirpur 10, Dhaka', dropoff_lat: '23.8069', dropoff_lng: '90.3687',
        },
      ]
    );

    expect(places).toEqual([
      { source: 'saved', name: 'Home', address: 'House 5, Road 3, Gulshan 1, Dhaka', latitude: 23.78, longitude: 90.415 },
      { source: 'recent', name: 'Bashundhara City', address: 'Bashundhara City, Panthapath, Dhaka', latitude: 23.7506, longitude: 90.3902 },
      { source: 'recent', name: 'Mirpur 10', address: 'Mirpur 10, Dhaka', latitude: 23.8069, longitude: 90.3687 },
    ]);
  });

  it('keeps at most five recent places', () => {
    const rides = Array.from({ length: 8 }, (_, i) => ({
      pickup_address: null, pickup_lat: 0, pickup_lng: 0,
      dropoff_address: `Place ${i}, Dhaka`, dropoff_lat: 23 + i / 100, dropoff_lng: 90,
    }));

    expect(toLocalPlaces([], rides)).toHaveLength(5);
  });
});
