import { act, renderHook } from '@testing-library/react-native';
import { useCombinedRoute } from '../hooks/useCombinedRoute';
import { poolService } from '../services/pool.service';
import type { StoredRoute } from '../types';

jest.mock('../services/pool.service', () => ({
  poolService: {
    getPoolRoute: jest.fn(),
  },
}));

const getPoolRoute = poolService.getPoolRoute as jest.Mock;

type Args = { poolId?: string; poolStatus: string; poolUpdatedAt?: string | null };

const ROUTE: StoredRoute = {
  poolId: 'pool-1',
  poolStatus: 'READY_TO_START',
  nextStopOrder: 1,
  totals: { distanceKm: 12, durationMinutes: 20 },
  stops: [
    {
      order: 1, rideId: 'ride-a', userId: 'user-a', type: 'PICKUP', name: 'Mirpur 10', address: 'Mirpur 10',
      location: { latitude: 23.8069, longitude: 90.3686 }, done: false, isCurrentUser: true,
    },
    {
      order: 2, rideId: 'ride-a', userId: 'user-a', type: 'DROPOFF', name: 'Motijheel', address: 'Motijheel',
      location: { latitude: 23.733, longitude: 90.4172 }, done: false, isCurrentUser: true,
    },
  ],
};

function renderRoute(initial: Args) {
  return renderHook((args: Args) => useCombinedRoute(args), { initialProps: initial });
}

const flush = () => act(async () => {
  await Promise.resolve();
});

describe('useCombinedRoute', () => {
  beforeEach(() => {
    getPoolRoute.mockReset();
    getPoolRoute.mockResolvedValue({ success: true, data: ROUTE });
  });

  it('does not ask for the stops outside a trip', async () => {
    renderRoute({ poolId: 'pool-1', poolStatus: 'WAITING_FOR_RIDERS' });
    await flush();

    expect(getPoolRoute).not.toHaveBeenCalled();
  });

  it('loads the stored stops once, and not again when the screen re-renders for a driver move', async () => {
    const { result, rerender } = renderRoute({ poolId: 'pool-1', poolStatus: 'READY_TO_START', poolUpdatedAt: 't1' });
    await flush();

    rerender({ poolId: 'pool-1', poolStatus: 'READY_TO_START', poolUpdatedAt: 't1' });
    await flush();

    expect(getPoolRoute).toHaveBeenCalledTimes(1);
    expect(getPoolRoute).toHaveBeenCalledWith('pool-1');
    expect(result.current.route).toEqual(ROUTE);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('asks again when the pool status changes', async () => {
    const { rerender } = renderRoute({ poolId: 'pool-1', poolStatus: 'READY_TO_START', poolUpdatedAt: 't1' });
    await flush();

    rerender({ poolId: 'pool-1', poolStatus: 'STARTED', poolUpdatedAt: 't1' });
    await flush();

    expect(getPoolRoute).toHaveBeenCalledTimes(2);
  });

  it('asks again when the pool changes (a stop done, a rider joined or left)', async () => {
    const { rerender } = renderRoute({ poolId: 'pool-1', poolStatus: 'STARTED', poolUpdatedAt: 't1' });
    await flush();

    rerender({ poolId: 'pool-1', poolStatus: 'STARTED', poolUpdatedAt: 't2' });
    await flush();

    expect(getPoolRoute).toHaveBeenCalledTimes(2);
  });

  it('reports a failed load without a route', async () => {
    getPoolRoute.mockResolvedValue({ success: false, error: { code: 'NOT_MEMBER', message: 'You are not a member of this pool' } });

    const { result } = renderRoute({ poolId: 'pool-1', poolStatus: 'STARTED', poolUpdatedAt: 't1' });
    await flush();

    expect(result.current.route).toBeNull();
    expect(result.current.error).toBe('You are not a member of this pool');
  });
});
