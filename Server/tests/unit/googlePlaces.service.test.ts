import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockConfig = vi.hoisted(() => ({ googleMaps: { apiKey: 'fake-server-key' } }));
vi.mock('../../src/config/env', () => ({ config: mockConfig }));
vi.mock('../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GooglePlacesService } from '../../src/services/googlePlaces.service';

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

describe('GooglePlacesService (never calls the real Google APIs)', () => {
  let service: GooglePlacesService;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockConfig.googleMaps.apiKey = 'fake-server-key';
    service = new GooglePlacesService();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('autocomplete', () => {
    it('asks Places API (New) for Bangladesh suggestions and takes the name from the suggestion', async () => {
      fetchMock.mockResolvedValue(jsonResponse({
        suggestions: [
          {
            placePrediction: {
              placeId: 'ChIJbanani11',
              text: { text: 'Banani 11, Dhaka, Bangladesh' },
              structuredFormat: {
                mainText: { text: 'Banani 11' },
                secondaryText: { text: 'Dhaka, Bangladesh' },
              },
            },
          },
          { queryPrediction: { text: { text: 'banani restaurants' } } },
        ],
      }));

      const results = await service.autocomplete('banani', { latitude: 23.79, longitude: 90.4 });

      expect(results).toEqual([{ placeId: 'ChIJbanani11', name: 'Banani 11', address: 'Dhaka, Bangladesh' }]);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
      expect(init.method).toBe('POST');
      expect(init.headers['X-Goog-Api-Key']).toBe('fake-server-key');
      const body = JSON.parse(init.body);
      expect(body.input).toBe('banani');
      expect(body.includedRegionCodes).toEqual(['bd']);
      expect(body.locationBias.circle.center).toEqual({ latitude: 23.79, longitude: 90.4 });
    });

    it('returns nothing without calling Google when no server key is set', async () => {
      mockConfig.googleMaps.apiKey = '';

      expect(await service.autocomplete('banani')).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws when Google answers with an error, so the caller can fall back', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'denied' } }, 403));

      await expect(service.autocomplete('banani')).rejects.toThrow('403');
    });
  });

  describe('placeLocation', () => {
    it('requests only the location field, the cheapest Place Details tier', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ location: { latitude: 23.7937, longitude: 90.4066 } }));

      const location = await service.placeLocation('ChIJbanani11');

      expect(location).toEqual({ latitude: 23.7937, longitude: 90.4066 });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://places.googleapis.com/v1/places/ChIJbanani11');
      expect(init.headers['X-Goog-FieldMask']).toBe('location');
      expect(JSON.stringify(init)).not.toContain('displayName');
    });
  });

  describe('reverseGeocode', () => {
    it('turns the first geocoder result into a short name and the full address', async () => {
      fetchMock.mockResolvedValue(jsonResponse({
        status: 'OK',
        results: [{
          formatted_address: 'Road 11, Banani, Dhaka 1213, Bangladesh',
          address_components: [
            { long_name: 'Road 11', types: ['route'] },
            { long_name: 'Banani', types: ['sublocality_level_1', 'sublocality'] },
          ],
        }],
      }));

      const found = await service.reverseGeocode({ latitude: 23.7937, longitude: 90.4066 });

      expect(found).toEqual({ name: 'Banani', address: 'Road 11, Banani, Dhaka 1213, Bangladesh' });
      const [url] = fetchMock.mock.calls[0];
      expect(url).toContain('https://maps.googleapis.com/maps/api/geocode/json?latlng=23.7937,90.4066');
    });

    it('returns null when Google finds no address', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ status: 'ZERO_RESULTS', results: [] }));

      expect(await service.reverseGeocode({ latitude: 0, longitude: 0 })).toBeNull();
    });
  });
});
