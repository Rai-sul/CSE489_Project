import React from 'react';
import { act, render } from '@testing-library/react-native';
import { Marker } from 'react-native-maps';
import { TripProgress } from '../src/components/pool/TripProgress';
import type { StoredRoute } from '../src/types';

jest.mock('react-native-safe-area-context', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native');
  return { SafeAreaView: View, SafeAreaProvider: View, useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) };
});
// Icons draw SVG, which the test renderer has no native side for.
jest.mock('lucide-react-native', () =>
  new Proxy({ __esModule: true }, { get: (target: Record<string, unknown>, name: string) => (name in target ? target[name] : () => null) })
);

const PASSENGERS = [
  {
    user_id: 'user-a', name: 'Asha', rating: 4.8,
    pickup: { lat: 23.8069, lng: 90.3686, address: 'Mirpur 10' },
    dropoff: { lat: 23.733, lng: 90.4172, address: 'Motijheel' },
  },
  {
    user_id: 'user-b', name: 'Bilal', rating: 4.5,
    pickup: { lat: 23.7575, lng: 90.39, address: 'Farmgate' },
    dropoff: { lat: 23.7389, lng: 90.3958, address: 'Shahbag' },
  },
];

const mockRealtime = {
  pool: {
    id: 'pool-1', status: 'STARTED', passengers: PASSENGERS, total_earnings: 200, fare_per_person: 100,
    current_passengers: 2, max_passengers: 3, vehicle_type: 'CAR', updated_at: '2026-09-28T10:00:00.000Z',
  },
  passengers: PASSENGERS,
  poolStatus: 'STARTED',
  poolCancelled: false,
  loading: false,
  error: null,
  lastUpdated: null,
  isConnected: true,
  refresh: jest.fn(),
};
const mockRoute: { route: StoredRoute | null; loading: boolean; refresh: jest.Mock } = { route: null, loading: false, refresh: jest.fn() };

jest.mock('../src/hooks/usePoolRealtime', () => ({ usePoolRealtime: () => mockRealtime }));
jest.mock('../src/hooks/usePoolRoute', () => ({ usePoolRoute: () => mockRoute }));
jest.mock('../src/hooks/useTripLocationUpdates', () => ({ useTripLocationUpdates: jest.fn() }));
jest.mock('../src/services/tripLocation', () => ({ sendTripLocation: jest.fn() }));
jest.mock('../src/services/location.service', () => ({
  locationService: { watchLocation: jest.fn(() => Promise.resolve({ remove: jest.fn() })) },
}));
jest.mock('../src/services/driver.service', () => ({
  driverService: {
    getNavigationLink: jest.fn(),
    markPickup: jest.fn(),
    markDropoff: jest.fn(),
    completeRide: jest.fn(),
    unassignFromPool: jest.fn(),
  },
}));

const stop = (order: number, rideId: string, userId: string, type: 'PICKUP' | 'DROPOFF', at: { lat: number; lng: number }, name: string) => ({
  order, rideId, userId, type, name, address: name,
  location: { latitude: at.lat, longitude: at.lng }, done: false, isCurrentUser: false,
});

const route = (totals: StoredRoute['totals']): StoredRoute => ({
  poolId: 'pool-1',
  poolStatus: 'STARTED',
  nextStopOrder: 1,
  totals,
  stops: [
    stop(1, 'ride-a', 'user-a', 'PICKUP', PASSENGERS[0].pickup, 'Mirpur 10'),
    stop(2, 'ride-b', 'user-b', 'PICKUP', PASSENGERS[1].pickup, 'Farmgate'),
    stop(3, 'ride-b', 'user-b', 'DROPOFF', PASSENGERS[1].dropoff, 'Shahbag'),
    stop(4, 'ride-a', 'user-a', 'DROPOFF', PASSENGERS[0].dropoff, 'Motijheel'),
  ],
});

async function renderTrip() {
  const screen = render(<TripProgress poolId="pool-1" initialLocation={null} onComplete={jest.fn()} onCancel={jest.fn()} />);
  await act(async () => {});
  return screen;
}

interface HostNode {
  type: string;
  children: (HostNode | string)[] | null;
}

/** Strings the screen renders outside a <Text>: Android refuses to draw those and crashes. */
function textOutsideText(node: HostNode | HostNode[] | string | null, parentType = 'root'): string[] {
  if (node === null) return [];
  if (typeof node === 'string') return parentType === 'Text' ? [] : [node];
  if (Array.isArray(node)) return node.flatMap((child) => textOutsideText(child, parentType));
  return (node.children ?? []).flatMap((child) => textOutsideText(child, node.type));
}

describe('Driver trip screen', () => {
  it('renders a trip whose road time rounds to 0 minutes', async () => {
    mockRoute.route = route({ distanceKm: 0.2, durationMinutes: 0 });

    const screen = await renderTrip();

    expect(textOutsideText(screen.toJSON() as HostNode | HostNode[] | null)).toEqual([]);
  });

  it('draws each stop once, as its numbered badge', async () => {
    mockRoute.route = route({ distanceKm: 9.4, durationMinutes: 27 });

    const screen = await renderTrip();

    expect(screen.UNSAFE_getAllByType(Marker)).toHaveLength(4);
    for (const label of ['1', '2', '3', '4']) {
      expect(screen.getByTestId(`stop-marker-${label}`)).toBeTruthy();
    }
  });

  it("still shows each passenger's pickup and drop-off before the stops load", async () => {
    mockRoute.route = null;

    const screen = await renderTrip();

    expect(screen.UNSAFE_getAllByType(Marker)).toHaveLength(4);
  });
});
