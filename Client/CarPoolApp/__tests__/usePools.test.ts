import { act, renderHook } from '@testing-library/react-native';
import { usePools } from '../hooks/usePools';
import { poolService } from '../services/pool.service';
import { ApiError } from '../utils/apiClient';

jest.mock('../services/pool.service', () => ({
  poolService: {
    joinPool: jest.fn(),
    searchPools: jest.fn(),
  },
}));

const joinPool = poolService.joinPool as jest.Mock;

describe('usePools.joinPool', () => {
  beforeEach(() => {
    joinPool.mockReset();
  });

  it("hands back the server's reason for a refused join", async () => {
    joinPool.mockRejectedValue(new ApiError(400, 'Pool is full', { success: false, error: { code: 'POOL_FULL', message: 'Pool is full' } }));
    const { result } = renderHook(() => usePools());

    let outcome: Awaited<ReturnType<typeof result.current.joinPool>> | undefined;
    await act(async () => {
      outcome = await result.current.joinPool('pool-1', 'ride-9');
    });

    expect(outcome).toEqual({ success: false, error: 'Pool is full', code: 'POOL_FULL', status: 400 });
  });

  // `error` is what the ride screen shows as "Search Failed" in place of the
  // pool list; the screen reports a failed join itself.
  it('leaves the search error alone when a join fails', async () => {
    joinPool.mockRejectedValue(new ApiError(400, 'Pool is full', { success: false, error: { code: 'POOL_FULL', message: 'Pool is full' } }));
    const { result } = renderHook(() => usePools());

    await act(async () => {
      await result.current.joinPool('pool-1', 'ride-9');
    });

    expect(result.current.error).toBeNull();
  });
});
