import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/env', () => ({
  config: { googleMaps: { apiKey: 'test-routes-key' } },
}));

vi.mock('../../src/services/cache.service', () => ({
  cacheService: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(true),
  },
}));

import { GoogleMapsService } from '../../src/services/googleMaps.service';

const locations = [
  { latitude: 23.8, longitude: 90.4 },
  { latitude: 23.81, longitude: 90.41 },
];

// A frozen stop order: pickup A, pickup B, drop-off B, drop-off A.
const stops = [
  { latitude: 23.806914, longitude: 90.368567 },
  { latitude: 23.757502, longitude: 90.389992 },
  { latitude: 23.733, longitude: 90.4172 },
  { latitude: 23.7331, longitude: 90.4175 },
];

const legsResponse = (legs: Array<{ duration: string; staticDuration: string; distanceMeters: number }>) => ({
  ok: true,
  status: 200,
  json: async () => ({ routes: [{ legs }] }),
  text: async () => '',
});

describe('GoogleMapsService traffic check (Routes API)', () => {
  let service: GoogleMapsService;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    service = new GoogleMapsService();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('times the frozen order in one TRAFFIC_AWARE request, stopping kerb-side, with no polyline', async () => {
    fetchMock.mockResolvedValue(
      legsResponse([
        { duration: '360s', staticDuration: '300s', distanceMeters: 3000 },
        { duration: '720.5s', staticDuration: '600s', distanceMeters: 6000 },
        { duration: '360s', staticDuration: '300s', distanceMeters: 3000 },
      ])
    );

    const legs = await service.computeLegDurations(stops);

    expect(legs).toEqual([
      { durationSeconds: 360, staticDurationSeconds: 300, distanceMeters: 3000 },
      { durationSeconds: 720.5, staticDurationSeconds: 600, distanceMeters: 6000 },
      { durationSeconds: 360, staticDurationSeconds: 300, distanceMeters: 3000 },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    expect(request.method).toBe('POST');
    expect(request.headers['X-Goog-FieldMask']).toBe('routes.legs.duration,routes.legs.staticDuration,routes.legs.distanceMeters');

    const body = JSON.parse(request.body);
    expect(body).toMatchObject({ travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', computeAlternativeRoutes: false });
    expect(body.optimizeWaypointOrder).toBeUndefined();
    const waypoints = [body.origin, ...body.intermediates, body.destination];
    expect(waypoints).toEqual(
      stops.map((stop) => ({ location: { latLng: stop }, sideOfRoad: true, vehicleStopover: true }))
    );
  });

  it('gives null when the legs do not match the stops', async () => {
    fetchMock.mockResolvedValue(legsResponse([{ duration: '360s', staticDuration: '300s', distanceMeters: 3000 }]));

    await expect(service.computeLegDurations(stops)).resolves.toBeNull();
  });

  it('backs off after a 403 and makes no call until the cooldown ends', async () => {
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, text: async () => '{"error":{"status":"PERMISSION_DENIED"}}' });

    await expect(service.computeLegDurations(stops)).resolves.toBeNull();
    expect(service.getRoutesApiFailure()).toMatchObject({ reason: 'PERMISSION_DENIED', status: 403 });
    expect(service.isTrafficCheckAvailable()).toBe(false);

    await expect(service.computeLegDurations(stops)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    nowSpy.mockReturnValue(now + 30 * 60_000 + 1);
    expect(service.isTrafficCheckAvailable()).toBe(true);
  });

  it('opens a cooldown for SERVICE_DISABLED and clears it after a successful request', async () => {
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({
        error: {
          status: 'PERMISSION_DENIED',
          details: [{ reason: 'SERVICE_DISABLED' }],
        },
      }),
    });

    await expect(service.computeLegDurations(stops)).resolves.toBeNull();
    expect(service.getRoutesApiFailure()).toMatchObject({ reason: 'SERVICE_DISABLED', status: 403 });

    nowSpy.mockReturnValue(now + 30 * 60_000 + 1);
    fetchMock.mockResolvedValueOnce(
      legsResponse([
        { duration: '60s', staticDuration: '60s', distanceMeters: 500 },
        { duration: '60s', staticDuration: '60s', distanceMeters: 500 },
        { duration: '60s', staticDuration: '60s', distanceMeters: 500 },
      ])
    );
    await expect(service.computeLegDurations(stops)).resolves.not.toBeNull();

    expect(service.getRoutesApiFailure()).toBeNull();
  });

  it('backs off briefly after a network error', async () => {
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));

    await expect(service.computeLegDurations(stops)).resolves.toBeNull();
    expect(service.getRoutesApiFailure()).toMatchObject({ reason: 'NETWORK_ERROR' });
    expect(service.isTrafficCheckAvailable()).toBe(false);
  });

  it('gives up on a traffic check that hangs, and backs off', async () => {
    vi.useFakeTimers();
    // Never answers; only an abort ends it.
    fetchMock.mockImplementation((_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }));

    const pending = service.computeLegDurations([{ latitude: 23.8, longitude: 90.4 }, { latitude: 23.75, longitude: 90.39 }]);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await pending).toBeNull();
    expect(service.isTrafficCheckAvailable()).toBe(false);
    vi.useRealTimers();
  });

  it('says no traffic check is possible without an API key', () => {
    const keyless = new GoogleMapsService();
    (keyless as any).apiKey = '';

    expect(keyless.isTrafficCheckAvailable()).toBe(false);
  });

  it('asks Directions for fixed waypoints without letting Google reorder them', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 'OK',
        routes: [{
          legs: [
            {
              distance: { value: 1_000, text: '1 km' },
              duration: { value: 120, text: '2 mins' },
              duration_in_traffic: { value: 150, text: '2.5 mins' },
              steps: [],
              start_location: { lat: 23.8, lng: 90.4 },
              end_location: { lat: 23.81, lng: 90.41 },
            },
            {
              distance: { value: 1_400, text: '1.4 km' },
              duration: { value: 180, text: '3 mins' },
              duration_in_traffic: { value: 210, text: '3.5 mins' },
              steps: [],
              start_location: { lat: 23.81, lng: 90.41 },
              end_location: { lat: 23.82, lng: 90.42 },
            },
          ],
          overview_polyline: { points: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' },
          bounds: {
            northeast: { lat: 23.82, lng: 90.42 },
            southwest: { lat: 23.8, lng: 90.4 },
          },
          summary: 'Road fallback',
        }],
      }),
    });

    const route = await service.getRoute(locations[0], { latitude: 23.82, longitude: 90.42 }, {
      waypoints: [locations[1]],
      trafficModel: 'best_guess',
    });

    expect(route?.legs).toEqual([
      { distance: 1, duration: 2.5, baseDuration: 2, polyline: '' },
      { distance: 1.4, duration: 3.5, baseDuration: 3, polyline: '' },
    ]);

    const requestUrl = new URL(fetchMock.mock.calls[0][0]);
    expect(requestUrl.pathname).toContain('/maps/api/directions/json');
    expect(requestUrl.searchParams.get('waypoints')).toBe('23.81,90.41');
    expect(requestUrl.searchParams.get('waypoints')).not.toContain('optimize:true');
  });
});
