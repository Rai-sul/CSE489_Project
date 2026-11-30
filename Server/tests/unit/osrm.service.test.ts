import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The OSRM client asks for one directed table per pool. These tests pin the
 * request (lng,lat order, kerb-side approaches, snap radius, never
 * fallback_speed), how answers and failures come back, the cache and the
 * demo-server throttle. fetch is stubbed; the cache is an in-memory map.
 */

const cache = vi.hoisted(() => ({ store: new Map<string, { value: unknown; ttl?: number }>() }));

vi.mock('../../src/services/unifiedCache.service', () => ({
  unifiedCacheService: {
    get: async (key: string) => (cache.store.has(key) ? cache.store.get(key)!.value : null),
    set: async (key: string, value: unknown, ttl?: number) => {
      cache.store.set(key, { value, ttl });
    },
    delete: async () => undefined,
    deletePattern: async () => 0,
  },
}));

import { OsrmService, OsrmNoSegmentError, OsrmUnavailableError } from '../../src/services/osrm.service';
import { OsrmConfig } from '../../src/config/matching';

const CFG: OsrmConfig = {
  carUrl: 'http://car.test',
  cngUrl: 'http://cng.test',
  usingDemoServer: false,
  datasetVersion: 'v1',
  timeoutMs: 50,
  snapRadiusMeters: 75,
  approach: 'curb',
  minIntervalMs: 0,
};

const MIRPUR = { latitude: 23.8, longitude: 90.4 };
const FARMGATE = { latitude: 23.75, longitude: 90.39 };
const OK_BODY = { code: 'Ok', durations: [[0, 600], [700, 0]], distances: [[0, 5000], [5200, 0]] };

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  cache.store.clear();
  fetchMock = vi.fn(async () => reply(OK_BODY));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('OsrmService.getTable', () => {
  it('asks for a kerb-side table in lng,lat order and never a fallback speed', async () => {
    await new OsrmService(CFG).getTable([MIRPUR, FARMGATE], 'CAR');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toBe(
      'http://car.test/table/v1/driving/90.400000,23.800000;90.390000,23.750000'
      + '?annotations=duration,distance&approaches=curb;curb&radiuses=75;75&generate_hints=false'
    );
    expect(url).not.toContain('fallback_speed');
  });

  it('sends CNG trips to the CNG profile', async () => {
    await new OsrmService(CFG).getTable([MIRPUR, FARMGATE], 'CNG');
    expect(String(fetchMock.mock.calls[0][0]).startsWith('http://cng.test/table/v1/driving/')).toBe(true);
  });

  it('keeps null cells: no road route is not a guess', async () => {
    fetchMock.mockResolvedValueOnce(reply({ code: 'Ok', durations: [[0, null], [120, 0]], distances: [[0, null], [900, 0]] }));
    expect(await new OsrmService(CFG).getTable([MIRPUR, FARMGATE], 'CAR')).toEqual({
      durations: [[0, null], [120, 0]],
      distances: [[0, null], [900, 0]],
    });
  });

  it('reports which pin has no road nearby, without retrying', async () => {
    fetchMock.mockResolvedValueOnce(reply({ code: 'NoSegment', message: 'Could not find a matching segment for coordinate 1' }, 400));
    const error = await new OsrmService(CFG).getTable([MIRPUR, FARMGATE], 'CAR').catch((e) => e);
    expect(error).toBeInstanceOf(OsrmNoSegmentError);
    expect(error.coordinateIndex).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a timeout once, then gives up as unavailable', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const error = await new OsrmService(CFG).getTable([MIRPUR, FARMGATE], 'CAR').catch((e) => e);
    expect(error).toBeInstanceOf(OsrmUnavailableError);
    expect(error.code).toBe('ROUTING_UNAVAILABLE');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('recovers when the retry succeeds after a server error', async () => {
    fetchMock.mockResolvedValueOnce(reply({ message: 'busy' }, 503));
    const result = await new OsrmService(CFG).getTable([MIRPUR, FARMGATE], 'CAR');
    expect(result.durations).toEqual([[0, 600], [700, 0]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a request OSRM refused', async () => {
    fetchMock.mockResolvedValueOnce(reply({ code: 'InvalidQuery', message: 'bad' }, 400));
    await expect(new OsrmService(CFG).getTable([MIRPUR, FARMGATE], 'CAR')).rejects.toBeInstanceOf(OsrmUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caches a table per profile, dataset, approach, radius and point order', async () => {
    const osrm = new OsrmService(CFG);
    await osrm.getTable([MIRPUR, FARMGATE], 'CAR');
    await osrm.getTable([MIRPUR, FARMGATE], 'CAR');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...cache.store.keys()]).toEqual(['osrm:table:v1:CAR:v1:curb:75:90.40000,23.80000;90.39000,23.75000']);
    expect(cache.store.get('osrm:table:v1:CAR:v1:curb:75:90.40000,23.80000;90.39000,23.75000')?.ttl).toBe(604800);

    // A→B is not B→A: the reversed request is a different table.
    await osrm.getTable([FARMGATE, MIRPUR], 'CAR');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never caches a failure', async () => {
    fetchMock.mockResolvedValueOnce(reply({ code: 'InvalidQuery' }, 400));
    const osrm = new OsrmService(CFG);
    await osrm.getTable([MIRPUR, FARMGATE], 'CAR').catch(() => undefined);
    await osrm.getTable([MIRPUR, FARMGATE], 'CAR');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('spaces requests on the throttled demo server', async () => {
    vi.useFakeTimers();
    const osrm = new OsrmService({ ...CFG, minIntervalMs: 1000 });
    const first = osrm.getTable([MIRPUR, FARMGATE], 'CAR');
    const second = osrm.getTable([FARMGATE, MIRPUR], 'CAR');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await Promise.all([first, second]);
  });

  it.each([
    ['one point', [MIRPUR]],
    ['a NaN latitude', [MIRPUR, { latitude: Number.NaN, longitude: 90.4 }]],
    ['a longitude out of range', [MIRPUR, { latitude: 23.7, longitude: 190 }]],
    ['eleven points', Array.from({ length: 11 }, () => MIRPUR)],
  ])('refuses %s before calling OSRM', async (_label, points) => {
    await expect(new OsrmService(CFG).getTable(points, 'CAR')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
