import React from 'react';
import { Image, Linking, Text } from 'react-native';
import { fireEvent, render } from '@testing-library/react-native';

// Set before the component loads: a configured key must not bring Google back.
process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY = 'fake-key-for-tests';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const StaticMapView = require('../components/StaticMapView').default;

describe('StaticMapView (Expo Go)', () => {
  const pickup = { latitude: 23.8103, longitude: 90.4125 };
  const dropoff = { latitude: 23.7806, longitude: 90.407 };

  beforeEach(() => {
    global.fetch = jest.fn();
  });

  it('shows a card without any Google map image or route request', () => {
    const screen = render(<StaticMapView pickupLocation={pickup} dropoffLocation={dropoff} />);

    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('opens the trip in Google Maps from its link', () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const screen = render(<StaticMapView pickupLocation={pickup} dropoffLocation={dropoff} />);

    fireEvent.press(screen.getByText('Open in Google Maps'));

    expect(openURL).toHaveBeenCalledWith(
      'https://www.google.com/maps/dir/?api=1&destination=23.7806,90.407&origin=23.8103,90.4125'
    );
  });

  it('still renders overlay children such as the back button', () => {
    const screen = render(
      <StaticMapView center={pickup}>
        <Text>Back</Text>
      </StaticMapView>
    );

    expect(screen.getByText('Back')).toBeTruthy();
  });
});
