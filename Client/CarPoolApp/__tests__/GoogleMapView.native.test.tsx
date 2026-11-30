import React from 'react';
import { act, render } from '@testing-library/react-native';
import MapView, { Marker, Polyline } from 'react-native-maps';
import DriverMarker from '../components/DriverMarker';
import GoogleMapView from '../components/GoogleMapView';

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { appOwnership: 'standalone' },
}));

const mockFitToCoordinates = jest.fn();

jest.mock('react-native-maps', () => {
  // Jest requires dependencies used by a mock factory to be loaded inside the factory.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  const MockMapView = React.forwardRef((props: { children?: React.ReactNode }, ref: unknown) => {
    React.useImperativeHandle(ref, () => ({
      animateToRegion: jest.fn(),
      fitToCoordinates: mockFitToCoordinates,
    }));
    return props.children ?? null;
  });
  MockMapView.displayName = 'MockMapView';

  return {
    __esModule: true,
    default: MockMapView,
    Marker: function Marker(props: { children?: React.ReactNode }) {
      return props.children ?? null;
    },
    Polyline: function Polyline() {
      return null;
    },
    PROVIDER_GOOGLE: 'google',
  };
});

describe('GoogleMapView draws pins, never a route line', () => {
  const pickup = { latitude: 23.8103, longitude: 90.4125 };
  const dropoff = { latitude: 23.7806, longitude: 90.407 };

  beforeEach(() => {
    global.fetch = jest.fn();
    // A configured key must not bring back client-side route fetching.
    process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY = 'fake-key-for-tests';
    mockFitToCoordinates.mockClear();
  });

  afterEach(() => {
    delete process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY;
  });

  it('never draws a route line: the Google Maps app picks the roads', async () => {
    const screen = render(
      <GoogleMapView
        center={pickup}
        pickupLocation={pickup}
        dropoffLocation={dropoff}
        markers={[{ id: 'stop-1', latitude: 23.8, longitude: 90.41, title: 'Co-rider pickup', icon: 'pickup', label: '1' }]}
      />
    );
    await act(async () => {});

    expect(screen.UNSAFE_queryAllByType(Polyline)).toHaveLength(0);
  });

  it('numbers the trip stops on their pins', async () => {
    const screen = render(
      <GoogleMapView
        center={pickup}
        markers={[
          { id: 'stop-1', latitude: 23.8, longitude: 90.41, title: 'Co-rider pickup', icon: 'pickup', label: '1' },
          { id: 'stop-4', latitude: 23.79, longitude: 90.4, title: 'Co-rider drop-off', icon: 'dropoff', label: '4' },
        ]}
      />
    );
    await act(async () => {});

    expect(screen.getByTestId('stop-marker-1')).toBeTruthy();
    expect(screen.getByText('4')).toBeTruthy();
  });

  it('shows just the pins when there is no server route', async () => {
    const screen = render(
      <GoogleMapView center={pickup} pickupLocation={pickup} dropoffLocation={dropoff} />
    );
    await act(async () => {});

    expect(screen.UNSAFE_queryAllByType(Polyline)).toHaveLength(0);
    expect(screen.UNSAFE_getAllByType(Marker)).toHaveLength(2);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('does not refit the map when re-rendered with equal coordinates', async () => {
    const screen = render(
      <GoogleMapView center={{ ...pickup }} pickupLocation={{ ...pickup }} dropoffLocation={{ ...dropoff }} />
    );
    await act(async () => {
      screen.UNSAFE_getByType(MapView).props.onMapReady();
    });
    expect(mockFitToCoordinates).toHaveBeenCalledTimes(1);

    // Parents build fresh objects on every render; equal coordinates are not a change.
    screen.rerender(
      <GoogleMapView center={{ ...pickup }} pickupLocation={{ ...pickup }} dropoffLocation={{ ...dropoff }} />
    );
    await act(async () => {});

    expect(mockFitToCoordinates).toHaveBeenCalledTimes(1);
  });

  it('refits the map when a pin really moves', async () => {
    const screen = render(
      <GoogleMapView center={pickup} pickupLocation={pickup} dropoffLocation={dropoff} />
    );
    await act(async () => {
      screen.UNSAFE_getByType(MapView).props.onMapReady();
    });

    screen.rerender(
      <GoogleMapView
        center={pickup}
        pickupLocation={pickup}
        dropoffLocation={{ latitude: 23.75, longitude: 90.39 }}
      />
    );
    await act(async () => {});

    expect(mockFitToCoordinates).toHaveBeenCalledTimes(2);
  });

  it('draws the driver as the car and keeps the camera still when only the driver moves', async () => {
    const driver = { latitude: 23.79, longitude: 90.4 };
    const screen = render(
      <GoogleMapView center={pickup} pickupLocation={pickup} dropoffLocation={dropoff} driverLocation={driver} />
    );
    await act(async () => {
      screen.UNSAFE_getByType(MapView).props.onMapReady();
    });

    expect(screen.UNSAFE_getByType(DriverMarker).props.coordinate).toEqual(driver);
    expect(mockFitToCoordinates).toHaveBeenCalledTimes(1);

    screen.rerender(
      <GoogleMapView
        center={pickup}
        pickupLocation={pickup}
        dropoffLocation={dropoff}
        driverLocation={{ latitude: 23.795, longitude: 90.405 }}
      />
    );
    await act(async () => {});

    expect(mockFitToCoordinates).toHaveBeenCalledTimes(1);
  });
});
