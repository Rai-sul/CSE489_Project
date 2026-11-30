import { useEffect } from 'react';
import { startTripLocationUpdates, stopTripLocationUpdates } from '../services/tripLocation';

/**
 * `active`: the trip screen shares the driver's location (also in the
 * background) while it is open. Inactive: a screen with no trip stops any
 * sharing left running, e.g. after the app was closed mid-trip.
 */
export function useTripLocationUpdates(active: boolean) {
  useEffect(() => {
    if (!active) {
      void stopTripLocationUpdates();
      return;
    }
    void startTripLocationUpdates();
    return () => {
      void stopTripLocationUpdates();
    };
  }, [active]);
}
