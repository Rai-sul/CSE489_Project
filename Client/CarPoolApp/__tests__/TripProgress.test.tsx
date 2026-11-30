import React from 'react';
import { render, within } from '@testing-library/react-native';
import { NavigationContext } from '@react-navigation/native';
import TripProgress from '../components/TripProgress';
import { useCombinedRoute } from '../hooks/useCombinedRoute';
import type { StoredRoute } from '../types';

// The map has its own tests; here it would only need the native module.
jest.mock('../components/GoogleMapView', () => () => null);
jest.mock('../hooks/useCombinedRoute', () => ({ useCombinedRoute: jest.fn() }));
jest.mock('../hooks/useDriverLocationRealtime', () => ({
  useDriverLocationRealtime: () => ({ driverLocation: null }),
}));
jest.mock('../hooks/usePoolRealtime', () => ({
  usePoolRealtime: () => ({
    pool: {
      id: 'pool-1',
      status: 'READY_TO_START',
      current_passengers: 2,
      max_passengers: 3,
      updated_at: '2026-09-28T10:00:00.000Z',
      pool_members: [],
    },
    members: [],
    searchTiming: null,
    coRiders: [],
    hasDriver: true,
    poolStatus: 'READY_TO_START',
    poolCancelled: false,
    loading: false,
    error: null,
    lastUpdated: null,
    isConnected: true,
    refresh: jest.fn(),
    clearUnreadMessages: jest.fn(),
  }),
}));

const route = (totals: StoredRoute['totals']): StoredRoute => ({
  poolId: 'pool-1',
  poolStatus: 'READY_TO_START',
  nextStopOrder: 1,
  totals,
  stops: [
    {
      order: 1, rideId: 'ride-a', userId: 'user-1', type: 'PICKUP', name: 'Mirpur 10', address: 'Mirpur 10',
      location: { latitude: 23.8069, longitude: 90.3686 }, done: false, isCurrentUser: true,
    },
    {
      order: 2, rideId: 'ride-a', userId: 'user-1', type: 'DROPOFF', name: 'Motijheel', address: 'Motijheel',
      location: { latitude: 23.733, longitude: 90.4172 }, done: false, isCurrentUser: true,
    },
  ],
});

function renderTrip() {
  return render(
    <NavigationContext.Provider value={{} as never}>
      <TripProgress
        userProfile={{ id: 'user-1', name: 'Rider', gender: 'male' } as never}
        selectedPool={{ id: 'pool-1', creator_user_id: 'user-2', current_passengers: 2, max_passengers: 3, eta: 12 } as never}
      />
    </NavigationContext.Provider>
  );
}

describe('Trip screen ETA badge', () => {
  it("shows the trip's road minutes from the stored route", () => {
    (useCombinedRoute as jest.Mock).mockReturnValue({ route: route({ distanceKm: 12, durationMinutes: 20 }), loading: false, error: null });

    const screen = renderTrip();

    expect(within(screen.getByTestId('eta-badge')).getByText('20 mins')).toBeTruthy();
  });

  it('is hidden without road totals, never a made-up countdown', () => {
    (useCombinedRoute as jest.Mock).mockReturnValue({ route: route(null), loading: false, error: null });

    const screen = renderTrip();

    expect(screen.queryByTestId('eta-badge')).toBeNull();
  });
});
