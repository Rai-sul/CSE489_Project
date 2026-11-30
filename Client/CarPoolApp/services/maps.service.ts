import { apiClient } from '../utils/apiClient';
import { API_ENDPOINTS } from '../config/api.config';

/**
 * Place search and address lookup. The server answers from the rider's saved
 * places and recent trips first and makes any paid Google call itself; the
 * app never talks to Google.
 */

export type LatLng = { latitude: number; longitude: number };

export interface PlaceSuggestion {
  source: 'saved' | 'recent' | 'google';
  name: string;
  address: string;
  // Saved places and recent trips come with coordinates...
  latitude?: number;
  longitude?: number;
  // ...Google suggestions with a place id instead (see placeLocation).
  placeId?: string;
}

export interface SuggestionsResult {
  suggestions: PlaceSuggestion[];
  // The server's daily Google budget ran out; these are local results only.
  limited: boolean;
}

export interface AddressLookupResult {
  name: string;
  address: string;
}

type Envelope<T> = { success: boolean; data: T };

// An address is only a label: never keep the rider waiting long for it.
const ADDRESS_LOOKUP_MAX_WAIT_MS = 4000;

async function suggestions(query: string, near?: LatLng): Promise<SuggestionsResult> {
  const params: Record<string, string> = { q: query };
  if (near) {
    params.lat = String(near.latitude);
    params.lng = String(near.longitude);
  }
  const response = await apiClient.get<Envelope<SuggestionsResult>>(API_ENDPOINTS.MAPS.SUGGESTIONS, params);
  return response.data;
}

/** Coordinates of a Google suggestion; its name and address come from the suggestion. */
async function placeLocation(placeId: string): Promise<LatLng | null> {
  const response = await apiClient.get<Envelope<{ location: LatLng | null }>>(
    API_ENDPOINTS.MAPS.PLACE_LOCATION(placeId)
  );
  return response.data.location;
}

/** Address at a point, or null when there is none, the request fails or it is slow. */
function lookupAddress(latitude: number, longitude: number): Promise<AddressLookupResult | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ADDRESS_LOOKUP_MAX_WAIT_MS);

    apiClient
      .get<Envelope<{ address: AddressLookupResult | null }>>(API_ENDPOINTS.MAPS.ADDRESS, {
        lat: String(latitude),
        lng: String(longitude),
      })
      .then((response) => resolve(response.data.address))
      .catch((error) => {
        console.log('[maps] Address lookup failed:', error);
        resolve(null);
      })
      .finally(() => clearTimeout(timer));
  });
}

export const mapsService = {
  suggestions,
  placeLocation,
  lookupAddress,
};
