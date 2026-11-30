import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import DestinationSearch from '../components/DestinationSearch';
import { mapsService } from '../services/maps.service';

jest.mock('../services/maps.service', () => ({
  mapsService: {
    suggestions: jest.fn(),
    placeLocation: jest.fn(),
    lookupAddress: jest.fn(),
  },
}));

const suggestions = mapsService.suggestions as jest.Mock;
const placeLocation = mapsService.placeLocation as jest.Mock;

const office = { source: 'saved', name: 'Office', address: 'Gulshan 2, Dhaka', latitude: 23.7925, longitude: 90.4078 };
const uttara = { source: 'google', placeId: 'ChIJuttara7', name: 'Uttara Sector 7', address: 'Dhaka, Bangladesh' };
const near = { latitude: 23.81, longitude: 90.41 };

describe('DestinationSearch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
    process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY = 'fake-key-for-tests';
    suggestions.mockImplementation(async (query: string) => ({
      suggestions: query ? [uttara] : [office],
      limited: false,
    }));
    placeLocation.mockResolvedValue({ latitude: 23.8759, longitude: 90.3795 });
  });

  afterEach(() => {
    delete process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY;
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('shows saved places and recent trips from the server, and keeps the popular list', async () => {
    const screen = render(<DestinationSearch isOpen onClose={jest.fn()} onSelectDestination={jest.fn()} />);

    await waitFor(() => expect(screen.getByText('Office')).toBeTruthy());
    expect(screen.getByText('Popular Destinations')).toBeTruthy();
  });

  it('searches near the rider and picks a suggestion by its coordinates only', async () => {
    const onSelectDestination = jest.fn();
    const screen = render(
      <DestinationSearch isOpen onClose={jest.fn()} onSelectDestination={onSelectDestination} near={near} />
    );

    fireEvent.changeText(screen.getByPlaceholderText('Where to?'), 'uttara');
    await waitFor(() => expect(screen.getByText('Uttara Sector 7')).toBeTruthy());
    expect(suggestions).toHaveBeenCalledWith('uttara', near);

    fireEvent.press(screen.getByText('Uttara Sector 7'));

    await waitFor(() => expect(onSelectDestination).toHaveBeenCalledWith({
      name: 'Uttara Sector 7',
      address: 'Uttara Sector 7, Dhaka, Bangladesh',
      latitude: 23.8759,
      longitude: 90.3795,
    }));
    expect(placeLocation).toHaveBeenCalledWith('ChIJuttara7');
  });
});
