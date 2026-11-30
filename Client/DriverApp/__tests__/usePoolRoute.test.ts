import { act, renderHook } from '@testing-library/react-native';
import { usePoolRoute } from '../src/hooks/usePoolRoute';
import { driverService } from '../src/services/driver.service';
import type { StoredRoute } from '../src/types';

jest.mock('../src/services/driver.service', () => ({
  driverService: {
    getPoolRoute: jest.fn(),
  },
}));

const getPoolRoute = driverService.getPoolRoute as jest.Mock;

const ROUTE: StoredRoute = {
  poolId: 'pool-1',
  poolStatus: 'READY_TO_START',
  nextStopOrder: 1,
  totals: { distanceKm: 12, durationMinutes: 20 },
  stops: [
    {
      order: 1, rideId: 'ride-a', userId: 'user-a', type: 'PICKUP', name: 'Mirpur 10', address: 'Mirpur 10',
      location: { latitude: 23.8069, longitude: 90.3686 }, done: false, isCurrentUser: false,
    },
    {
      order: 2, rideId: 'ride-a', userId: 'user-a', type: 'DROPOFF', name: 'Motijheel', address: 'Motijheel',
      location: { latitude: 23.733, longitude: 90.4172 }, done: false, isCurrentUser: false,
    },
  ],
};

type Props = { poolId: string; status: string; updatedAt?: string | null };

function renderRoute(initial: Props) {
  return renderHook(({ poolId, status, updatedAt }: Props) => usePoolRoute(poolId, status, updatedAt), {
    initialProps: initial,
  });
}

const flush = () => act(async () => {
  await Promise.resolve();
});

// The stop list is the only way to drive the trip, so a failed load must not
// leave the driver without it.
describe('usePoolRoute after a failed load', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('says so, and tries again by itself', async () => {
    jest.useFakeTimers();
    getPoolRoute.mockReset();
    getPoolRoute.mockRejectedValueOnce(new Error('Network request failed')).mockResolvedValue({ success: true, data: ROUTE });

    const { result } = renderRoute({ poolId: 'pool-1', status: 'READY_TO_START' });
    await flush();
    expect(result.current.route).toBeNull();
    expect(result.current.error).toBe('Network request failed');

    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    await flush();

    expect(getPoolRoute).toHaveBeenCalledTimes(2);
    expect(result.current.route).toEqual(ROUTE);
    expect(result.current.error).toBeNull();
  });
});

describe('usePoolRoute', () => {
  beforeEach(() => {
    getPoolRoute.mockReset();
    getPoolRoute.mockResolvedValue({ success: true, data: ROUTE });
  });

  it('loads the stored stops once per status, and not when the screen re-renders for a location change', async () => {
    const { result, rerender } = renderRoute({ poolId: 'pool-1', status: 'READY_TO_START', updatedAt: 't1' });
    await flush();

    rerender({ poolId: 'pool-1', status: 'READY_TO_START', updatedAt: 't1' });
    await flush();
    expect(getPoolRoute).toHaveBeenCalledTimes(1);
    expect(result.current.route).toEqual(ROUTE);

    rerender({ poolId: 'pool-1', status: 'STARTED', updatedAt: 't1' });
    await flush();
    expect(getPoolRoute).toHaveBeenCalledTimes(2);
  });

  it('asks again after refresh(), for example after a stop is marked done', async () => {
    const { result } = renderRoute({ poolId: 'pool-1', status: 'STARTED', updatedAt: 't1' });
    await flush();

    await act(async () => {
      result.current.refresh();
      await Promise.resolve();
    });

    expect(getPoolRoute).toHaveBeenCalledTimes(2);
  });

  it('does not ask before the driver has accepted the pool', async () => {
    renderRoute({ poolId: 'pool-1', status: 'WAITING_FOR_RIDERS' });
    await flush();

    expect(getPoolRoute).not.toHaveBeenCalled();
  });
});
