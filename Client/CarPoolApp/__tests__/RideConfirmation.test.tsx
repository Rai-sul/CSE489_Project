import React from 'react';
import { Alert } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import RideConfirmation from '../components/RideConfirmation';
import AvailablePoolCard from '../components/AvailablePoolCard';
import { recoverFromFailedJoin } from '../utils/joinFailure';
import { rideService } from '../services/ride.service';
import type { PoolMatchSummary } from '../types';

jest.mock('react-native-safe-area-context', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('react-native-safe-area-context/jest/mock').default
);

const mockMapProps: any[] = [];
jest.mock('../components/GoogleMapView', () => ({
  __esModule: true,
  default: function MockGoogleMapView(props: any) {
    mockMapProps.push(props);
    return null;
  },
}));

jest.mock('../components/PriyoSathiInviteModal', () => ({
  __esModule: true,
  default: () => null,
}));

// Stable hook results, like the real hooks give between renders.
const mockPools = {
  searchPools: jest.fn(),
  createPool: jest.fn(),
  joinPool: jest.fn(),
  searchResults: null as null | { pools: PoolMatchSummary[] },
  loading: false,
  error: null,
};
jest.mock('../hooks/usePools', () => ({ usePools: () => mockPools }));

const mockRides = { requestRide: jest.fn() };
jest.mock('../hooks/useRides', () => ({ useRides: () => mockRides }));

const mockAdvance = {
  createBooking: jest.fn(),
  fetchBookings: jest.fn(),
  timing: null,
  loading: false,
  error: null,
};
jest.mock('../hooks/useAdvanceBookings', () => ({ useAdvanceBookings: () => mockAdvance }));

jest.mock('../services/ride.service', () => ({
  rideService: { getRideEstimate: jest.fn(), cancelRide: jest.fn(() => Promise.resolve({ success: true })) },
}));

jest.mock('../services/pool.service', () => ({
  poolService: {
    getPoolPreview: jest.fn(() => Promise.resolve({ success: false, message: 'No preview in tests' })),
    getPoolById: jest.fn(() => Promise.resolve({ success: false })),
  },
}));

jest.mock('../services/priyoSathi.service', () => ({
  priyoSathiService: {
    getCompanions: jest.fn(() => Promise.resolve({ success: true, data: { companions: [] } })),
    getNearbyCompanions: jest.fn(() => Promise.resolve({})),
  },
}));

const pickup = { name: 'Home', address: 'Road 1, Dhaka', latitude: 23.8103, longitude: 90.4125 };
const destination = { name: 'Office', address: 'Gulshan 2, Dhaka', latitude: 23.7925, longitude: 90.4078 };

const serverRoute = {
  encoded: 'encoded-by-server',
  coordinates: [
    { lat: 23.8103, lng: 90.4125 },
    { lat: 23.8, lng: 90.41 },
    { lat: 23.7925, lng: 90.4078 },
  ],
  summary: 'Airport Road',
};

const estimate = {
  distanceKm: 3.2,
  durationMinutes: 12,
  durationInTraffic: 15,
  eta: '15 min',
  etaWithoutTraffic: '12 min',
  estimatedFare: 120,
  estimatedSavings: 40,
  trafficLevel: 'moderate',
};

function renderScreen(props: { pickupLocation?: typeof pickup; destination?: typeof destination } = {}) {
  return render(
    <RideConfirmation
      pickupLocation={props.pickupLocation ?? pickup}
      destination={props.destination ?? destination}
      userProfile={null}
      rideType={null}
      onPoolSelect={jest.fn()}
      onBack={jest.fn()}
    />
  );
}

describe('RideConfirmation map', () => {
  beforeEach(() => {
    mockMapProps.length = 0;
    (rideService.getRideEstimate as jest.Mock).mockReset();
    (rideService.getRideEstimate as jest.Mock).mockResolvedValue({
      success: true,
      data: { estimate, route: serverRoute },
    });
  });

  it('does not draw the route the fare estimate returned: the app draws pins only', async () => {
    const screen = renderScreen();

    fireEvent.press(screen.getByText('Car'));

    await waitFor(() => expect(rideService.getRideEstimate).toHaveBeenCalled());
    const latest = mockMapProps[mockMapProps.length - 1];
    expect(latest.routeCoordinates).toBeUndefined();
    expect(latest.routePolyline).toBeUndefined();
  });

  it('shows just the pins before an estimate arrives', () => {
    renderScreen();

    const latest = mockMapProps[mockMapProps.length - 1];
    expect(latest.routeCoordinates).toBeUndefined();
    expect(latest.routePolyline).toBeUndefined();
    expect(latest.pickupLocation).toEqual({ latitude: 23.8103, longitude: 90.4125 });
  });

  it('passes the same pin objects to the map on every render', async () => {
    const screen = renderScreen();
    const first = mockMapProps[mockMapProps.length - 1];

    screen.rerender(
      <RideConfirmation
        pickupLocation={{ ...pickup }}
        destination={{ ...destination }}
        userProfile={null}
        rideType={null}
        onPoolSelect={jest.fn()}
        onBack={jest.fn()}
      />
    );
    await act(async () => {});

    const latest = mockMapProps[mockMapProps.length - 1];
    expect(latest.pickupLocation).toBe(first.pickupLocation);
    expect(latest.dropoffLocation).toBe(first.dropoffLocation);
    expect(latest.markers).toBe(first.markers);
  });

  it('does not ask for a new estimate when re-rendered with the same trip', async () => {
    const screen = renderScreen();
    fireEvent.press(screen.getByText('Car'));
    await waitFor(() => expect(rideService.getRideEstimate).toHaveBeenCalledTimes(1));

    screen.rerender(
      <RideConfirmation
        pickupLocation={{ ...pickup }}
        destination={{ ...destination }}
        userProfile={null}
        rideType={null}
        onPoolSelect={jest.fn()}
        onBack={jest.fn()}
      />
    );
    await act(async () => {});

    expect(rideService.getRideEstimate).toHaveBeenCalledTimes(1);
  });
});

const summary: PoolMatchSummary = {
  poolId: 'pool-1',
  isAdvance: false,
  currentPassengers: 1,
  maxPassengers: 3,
  seatsLeft: 2,
  yourExtraMinutes: 3,
  yourTripMinutes: 18,
  yourPickupStop: 2,
  stopCount: 4,
  trafficChecked: false,
};

describe('Selected pool', () => {
  const coRider = { latitude: 23.8069, longitude: 90.3686 };
  const coRiderEnd = { latitude: 23.733, longitude: 90.4172 };
  const stops = [
    { order: 1, rideId: 'ride-c', userId: 'user-c', type: 'PICKUP', name: 'Mirpur 10', address: 'Mirpur 10', location: coRider, isCurrentUser: false },
    { order: 2, rideId: 'NEW_RIDER', userId: 'me', type: 'PICKUP', name: 'Home', address: 'Road 1, Dhaka', location: pickup, isCurrentUser: true },
    { order: 3, rideId: 'NEW_RIDER', userId: 'me', type: 'DROPOFF', name: 'Office', address: 'Gulshan 2, Dhaka', location: destination, isCurrentUser: true },
    { order: 4, rideId: 'ride-c', userId: 'user-c', type: 'DROPOFF', name: 'Motijheel', address: 'Motijheel', location: coRiderEnd, isCurrentUser: false },
  ];
  const preview = {
    success: true,
    data: {
      poolId: 'pool-1',
      memberCount: 2,
      userEstimate: { fare: 90, savings: 30, durationMinutes: 18, distanceKm: 6.1, extraMinutes: 3 },
      stops,
      trafficChecked: false,
    },
  };
  // The pool's creator is its only other rider.
  const details = {
    success: true,
    data: {
      pool: {
        id: 'pool-1',
        creator_user_id: 'user-c',
        pool_members: [{
          user_id: 'user-c',
          user: { full_name: 'Karim' },
          ride: {
            pickup_lat: coRider.latitude, pickup_lng: coRider.longitude, pickup_address: 'Mirpur 10',
            dropoff_lat: coRiderEnd.latitude, dropoff_lng: coRiderEnd.longitude, dropoff_address: 'Motijheel',
          },
        }],
      },
    },
  };
  const { poolService } = jest.requireMock('../services/pool.service');

  beforeEach(() => {
    mockMapProps.length = 0;
    mockPools.searchResults = { pools: [summary] };
    (rideService.getRideEstimate as jest.Mock).mockResolvedValue({ success: true, data: { estimate, route: null } });
  });

  afterEach(() => {
    mockPools.searchResults = null;
    (poolService.getPoolPreview as jest.Mock).mockReset();
    (poolService.getPoolById as jest.Mock).mockReset();
    (poolService.getPoolPreview as jest.Mock).mockResolvedValue({ success: false, message: 'No preview in tests' });
    (poolService.getPoolById as jest.Mock).mockResolvedValue({ success: false });
  });

  it("numbers the co-rider's pins by the planned order, even when the pool details arrive last", async () => {
    let answerDetails: (value: unknown) => void = () => undefined;
    (poolService.getPoolById as jest.Mock).mockReturnValue(new Promise((resolve) => { answerDetails = resolve; }));
    (poolService.getPoolPreview as jest.Mock).mockResolvedValue(preview);
    const labels = () => (mockMapProps[mockMapProps.length - 1].markers as Array<{ label?: string }>).map((m) => m.label);

    const screen = renderScreen();
    fireEvent.press(screen.getByText('Car'));
    fireEvent.press(await screen.findByText('2 seats left'));
    await waitFor(() => expect(labels()).toEqual(['1', '4']));

    await act(async () => {
      answerDetails(details);
    });

    expect(labels()).toEqual(['1', '4']);
  });

  it('lets go of a pool the server refused, so its old preview is not offered again', async () => {
    (poolService.getPoolPreview as jest.Mock).mockResolvedValue(preview);
    mockRides.requestRide.mockResolvedValue({ success: true, data: { id: 'ride-9' } });
    mockPools.joinPool.mockResolvedValue({ success: false, error: 'The pool changed', code: 'POOL_CHANGED', status: 400 });
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);

    const screen = renderScreen();
    fireEvent.press(screen.getByText('Car'));
    fireEvent.press(await screen.findByText('2 seats left'));
    fireEvent.press(await screen.findByText('Join RideShare Pool'));

    await waitFor(() => expect(rideService.cancelRide).toHaveBeenCalledWith('ride-9', expect.any(String)));
    await waitFor(() => expect(screen.queryByText('Join RideShare Pool')).toBeNull());
    expect(screen.queryByText(/৳90 for you/)).toBeNull();
  });

  it("lists the pool's creator among the co-riders", async () => {
    (poolService.getPoolById as jest.Mock).mockResolvedValue(details);
    (poolService.getPoolPreview as jest.Mock).mockResolvedValue(preview);

    const screen = renderScreen();
    fireEvent.press(screen.getByText('Car'));
    fireEvent.press(await screen.findByText('2 seats left'));

    expect(await screen.findByText(/Karim: Mirpur 10 → Motijheel/)).toBeTruthy();
  });
});

describe('Search while road routing is down', () => {
  afterEach(() => {
    mockPools.searchResults = null;
  });

  it('says the roads could not be checked, not just that there are no pools', async () => {
    mockPools.searchResults = { pools: [], routing_unavailable: true } as unknown as typeof mockPools.searchResults;
    (rideService.getRideEstimate as jest.Mock).mockResolvedValue({ success: true, data: { estimate, route: null } });

    const screen = renderScreen();
    fireEvent.press(screen.getByText('Car'));

    expect(await screen.findByText(/couldn.t check the roads/i)).toBeTruthy();
  });
});

describe('Pool card', () => {
  it('shows what joining means for you, in numbers the server worked out', () => {
    const screen = render(<AvailablePoolCard pool={summary} isSelected={false} onPress={jest.fn()} />);

    expect(screen.getByText('+3 min')).toBeTruthy();
    expect(screen.getByText('2nd')).toBeTruthy();
    expect(screen.getByText('18 min')).toBeTruthy();
    expect(screen.getByText('2 seats left')).toBeTruthy();
    expect(screen.getByText(/No live traffic/)).toBeTruthy();
  });
});

describe('Joining a pool that changed', () => {
  const actions = () => ({
    cancelRide: jest.fn(() => Promise.resolve()),
    notify: jest.fn(),
    research: jest.fn(),
    joinedAnyway: jest.fn(() => Promise.resolve(false as boolean | null)),
  });

  // A timeout or dropped connection says nothing about whether the join went
  // through; cancelling a ride that is in the pool would strand the rider.
  it('carries on as joined when the answer was lost but the ride made it into the pool', async () => {
    const act = { ...actions(), joinedAnyway: jest.fn(() => Promise.resolve(true)) };

    expect(await recoverFromFailedJoin({ error: 'Request timeout', status: 408 }, 'ride-9', act)).toBe('JOINED');
    expect(act.cancelRide).not.toHaveBeenCalled();
  });

  it('cancels the ride when a lost join did not go through', async () => {
    const act = actions();

    expect(await recoverFromFailedJoin({ error: 'Network request failed', status: 0 }, 'ride-9', act)).toBe('FAILED');
    expect(act.cancelRide).toHaveBeenCalledWith('ride-9', expect.any(String));
  });

  it('leaves the ride alone, and says so, when it cannot tell whether the join went through', async () => {
    const act = { ...actions(), joinedAnyway: jest.fn(() => Promise.resolve(null)) };

    expect(await recoverFromFailedJoin({ error: 'Something went wrong', code: 'INTERNAL_ERROR', status: 500 }, 'ride-9', act)).toBe('UNCONFIRMED');
    expect(act.cancelRide).not.toHaveBeenCalled();
    expect(act.notify).toHaveBeenCalled();
  });

  it('cancels the ride it just created and searches again', async () => {
    const act = actions();

    const outcome = await recoverFromFailedJoin({ error: 'The pool changed', code: 'POOL_CHANGED' }, 'ride-9', act);

    expect(outcome).toBe('RESEARCHED');
    expect(act.cancelRide).toHaveBeenCalledWith('ride-9', expect.any(String));
    expect(act.notify).toHaveBeenCalled();
    expect(act.research).toHaveBeenCalledTimes(1);
  });

  it('re-searches when the pool no longer fits the trip', async () => {
    const act = actions();

    expect(await recoverFromFailedJoin({ code: 'ROUTE_NOT_COMPATIBLE' }, 'ride-9', act)).toBe('RESEARCHED');
  });

  // The list on screen is out of date in each case: the pool filled up, closed,
  // is gone, or already has this rider.
  it.each(['POOL_FULL', 'POOL_NO_LONGER_JOINABLE', 'POOL_NO_LONGER_ACTIVE', 'POOL_NOT_FOUND', 'ALREADY_IN_POOL'])(
    'says why and searches again after %s',
    async (code) => {
      const act = actions();

      const outcome = await recoverFromFailedJoin({ error: 'Pool is full', code }, 'ride-9', act);

      expect(outcome).toBe('RESEARCHED');
      expect(act.cancelRide).toHaveBeenCalledWith('ride-9', expect.any(String));
      expect(act.notify).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('Pool is full'));
      expect(act.research).toHaveBeenCalledTimes(1);
    }
  );

  it('tells the rider what went wrong on any other failure, and leaves the list alone', async () => {
    const act = actions();

    const outcome = await recoverFromFailedJoin(
      { error: 'Road routing is unavailable right now. Please try again shortly.', code: 'ROUTING_UNAVAILABLE' },
      'ride-9',
      act
    );

    expect(outcome).toBe('FAILED');
    expect(act.cancelRide).toHaveBeenCalledWith('ride-9', expect.any(String));
    expect(act.notify).toHaveBeenCalledWith(expect.any(String), 'Road routing is unavailable right now. Please try again shortly.');
    expect(act.research).not.toHaveBeenCalled();
  });

  it('still tells the rider something when the failure has no message', async () => {
    const act = actions();

    expect(await recoverFromFailedJoin({}, 'ride-9', act)).toBe('FAILED');
    expect(act.notify).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/\S/));
  });
});
