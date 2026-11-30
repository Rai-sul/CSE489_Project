import { renderHook } from '@testing-library/react-native';
import { useTripLocationUpdates } from '../src/hooks/useTripLocationUpdates';
import { startTripLocationUpdates, stopTripLocationUpdates } from '../src/services/tripLocation';

jest.mock('../src/services/tripLocation', () => ({
  startTripLocationUpdates: jest.fn().mockResolvedValue(true),
  stopTripLocationUpdates: jest.fn().mockResolvedValue(undefined),
}));

const start = startTripLocationUpdates as jest.Mock;
const stop = stopTripLocationUpdates as jest.Mock;

describe('useTripLocationUpdates', () => {
  beforeEach(() => {
    start.mockClear();
    stop.mockClear();
  });

  it('shares the location while the trip screen is open and stops when it closes', () => {
    const { unmount } = renderHook(() => useTripLocationUpdates(true));

    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();

    unmount();

    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('stops leftover sharing where there is no trip', () => {
    const { unmount } = renderHook(() => useTripLocationUpdates(false));

    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();

    unmount();

    expect(stop).toHaveBeenCalledTimes(1);
  });
});
