import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import * as ExpoLocation from 'expo-location';
import LocationSearch from '../components/LocationSearch';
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
const lookupAddress = mapsService.lookupAddress as jest.Mock;

const home = { source: 'saved', name: 'Home', address: 'House 5, Road 3, Gulshan 1, Dhaka', latitude: 23.78, longitude: 90.415 };
const mall = { source: 'recent', name: 'Bashundhara City', address: 'Bashundhara City, Panthapath, Dhaka', latitude: 23.7506, longitude: 90.3902 };
const mirpur = { source: 'google', placeId: 'ChIJmirpur10', name: 'Mirpur 10', address: 'Dhaka, Bangladesh' };

function renderSearch(onSelectLocation = jest.fn()) {
  const screen = render(
    <LocationSearch
      isOpen
      onClose={jest.fn()}
      onSelectLocation={onSelectLocation}
      placeholder="Search pickup location..."
      type="pickup"
    />
  );
  return { screen, onSelectLocation };
}

describe('LocationSearch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
    process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY = 'fake-key-for-tests';
    suggestions.mockImplementation(async (query: string) => ({
      suggestions: query ? [mirpur] : [home, mall],
      limited: false,
    }));
    placeLocation.mockResolvedValue({ latitude: 23.8069, longitude: 90.3687 });
  });

  afterEach(() => {
    delete process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY;
    // Every Google call goes through the server now.
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("shows the rider's saved places and recent trips instead of a made-up list", async () => {
    const { screen } = renderSearch();

    await waitFor(() => expect(screen.getByText('Home')).toBeTruthy());
    expect(screen.getByText('Bashundhara City')).toBeTruthy();
    expect(screen.queryByText('Gulshan Office Complex')).toBeNull();
  });

  it('picks a saved place with its own coordinates, without another request', async () => {
    const { screen, onSelectLocation } = renderSearch();
    await waitFor(() => expect(screen.getByText('Home')).toBeTruthy());

    fireEvent.press(screen.getByText('Home'));

    await waitFor(() => expect(onSelectLocation).toHaveBeenCalledWith({
      name: 'Home',
      address: home.address,
      latitude: 23.78,
      longitude: 90.415,
    }));
    expect(placeLocation).not.toHaveBeenCalled();
  });

  it("searches through the server and keeps a suggestion's own name when picked", async () => {
    const { screen, onSelectLocation } = renderSearch();

    fireEvent.changeText(screen.getByPlaceholderText('Search pickup location...'), 'mirpur');
    await waitFor(() => expect(screen.getByText('Mirpur 10')).toBeTruthy());
    expect(suggestions).toHaveBeenCalledWith('mirpur', undefined);

    fireEvent.press(screen.getByText('Mirpur 10'));

    await waitFor(() => expect(onSelectLocation).toHaveBeenCalledWith({
      name: 'Mirpur 10',
      address: 'Mirpur 10, Dhaka, Bangladesh',
      latitude: 23.8069,
      longitude: 90.3687,
    }));
    expect(placeLocation).toHaveBeenCalledWith('ChIJmirpur10');
  });

  it('does not pick a made-up spot when the place has no coordinates', async () => {
    placeLocation.mockResolvedValue(null);
    const { screen, onSelectLocation } = renderSearch();
    fireEvent.changeText(screen.getByPlaceholderText('Search pickup location...'), 'mirpur');
    await waitFor(() => expect(screen.getByText('Mirpur 10')).toBeTruthy());

    fireEvent.press(screen.getByText('Mirpur 10'));

    await waitFor(() => expect(placeLocation).toHaveBeenCalled());
    expect(onSelectLocation).not.toHaveBeenCalled();
  });

  it('looks up the address of the current location through the server', async () => {
    (ExpoLocation.requestForegroundPermissionsAsync as jest.Mock).mockResolvedValue({ status: 'granted' });
    (ExpoLocation.getCurrentPositionAsync as jest.Mock).mockResolvedValue({
      coords: { latitude: 23.7937, longitude: 90.4066 },
    });
    lookupAddress.mockResolvedValue({ name: 'Banani', address: 'Road 11, Banani, Dhaka' });
    const { screen, onSelectLocation } = renderSearch();

    fireEvent.press(screen.getByText('Use Current Location'));

    await waitFor(() => expect(onSelectLocation).toHaveBeenCalledWith({
      name: 'Banani',
      address: 'Road 11, Banani, Dhaka',
      latitude: 23.7937,
      longitude: 90.4066,
    }));
    expect(lookupAddress).toHaveBeenCalledWith(23.7937, 90.4066);
  });
});
