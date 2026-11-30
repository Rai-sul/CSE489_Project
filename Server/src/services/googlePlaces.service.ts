import { config } from '../config/env';
import { logger } from '../utils/logger';

/**
 * Paid Google calls for place search: Places API (New) and the Geocoding API.
 * Nothing here is cached: Google's terms allow storing only place IDs.
 */

const PLACES_BASE_URL = 'https://places.googleapis.com/v1';
const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const REQUEST_TIMEOUT_MS = 5000;

export interface LatLng {
  latitude: number;
  longitude: number;
}

export interface GooglePlaceSuggestion {
  placeId: string;
  name: string;
  address: string;
}

export interface FoundAddress {
  name: string;
  address: string;
}

// The parts of Google's responses that we read.
interface AutocompleteResponse {
  suggestions?: {
    placePrediction?: {
      placeId?: string;
      structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
    };
  }[];
}

interface PlaceDetailsResponse {
  location?: { latitude?: number; longitude?: number };
}

interface GeocodeResult {
  formatted_address?: string;
  address_components?: { long_name: string; types: string[] }[];
}

interface GeocodeResponse {
  status?: string;
  results?: GeocodeResult[];
}

// Geocoder address types that make a short, human name, in order of preference.
const NAME_TYPES = ['establishment', 'point_of_interest', 'premise', 'neighborhood', 'sublocality_level_1', 'sublocality'];

function placeNameFrom(result: GeocodeResult): string {
  const components = result.address_components ?? [];
  for (const type of NAME_TYPES) {
    const match = components.find((component) => component.types.includes(type));
    if (match) return match.long_name;
  }

  const firstPart = String(result.formatted_address ?? '').split(',')[0]?.trim();
  return firstPart && !/^\d/.test(firstPart) ? firstPart : 'Current location';
}

export class GooglePlacesService {
  private get apiKey(): string {
    return config.googleMaps.apiKey;
  }

  /**
   * Autocomplete (New), limited to Bangladesh. The name and address come from
   * the suggestion itself, so picking one needs only the place's location.
   */
  async autocomplete(input: string, near?: LatLng): Promise<GooglePlaceSuggestion[]> {
    if (!this.apiKey) {
      logger.warn('[GooglePlaces] GOOGLE_MAPS_API_KEY is not set; skipping autocomplete');
      return [];
    }

    const body: Record<string, unknown> = { input, includedRegionCodes: ['bd'] };
    if (near) {
      body.locationBias = { circle: { center: near, radius: 30000 } };
    }

    const response = await fetch(`${PLACES_BASE_URL}/places:autocomplete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': this.apiKey,
        'X-Goog-FieldMask': 'suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Places autocomplete failed: ${response.status}`);
    }

    const data = (await response.json()) as AutocompleteResponse;
    return (data.suggestions ?? []).flatMap((suggestion) => {
      const prediction = suggestion.placePrediction;
      if (!prediction?.placeId) return [];
      return [{
        placeId: prediction.placeId,
        name: prediction.structuredFormat?.mainText?.text ?? '',
        address: prediction.structuredFormat?.secondaryText?.text ?? '',
      }];
    });
  }

  /**
   * Place Details (New) for the `location` field only, the cheapest tier.
   * Never add displayName or other Pro fields: they bill the call at a higher tier.
   */
  async placeLocation(placeId: string): Promise<LatLng | null> {
    if (!this.apiKey) {
      logger.warn('[GooglePlaces] GOOGLE_MAPS_API_KEY is not set; skipping place details');
      return null;
    }

    const response = await fetch(`${PLACES_BASE_URL}/places/${encodeURIComponent(placeId)}`, {
      headers: {
        'X-Goog-Api-Key': this.apiKey,
        'X-Goog-FieldMask': 'location',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Place details failed: ${response.status}`);
    }

    const data = (await response.json()) as PlaceDetailsResponse;
    const latitude = data.location?.latitude;
    const longitude = data.location?.longitude;
    return typeof latitude === 'number' && typeof longitude === 'number'
      && Number.isFinite(latitude) && Number.isFinite(longitude)
      ? { latitude, longitude }
      : null;
  }

  /** Reverse geocoding: the address at a point, or null when Google has none. */
  async reverseGeocode(point: LatLng): Promise<FoundAddress | null> {
    if (!this.apiKey) {
      logger.warn('[GooglePlaces] GOOGLE_MAPS_API_KEY is not set; skipping reverse geocoding');
      return null;
    }

    const url = `${GEOCODE_URL}?latlng=${point.latitude},${point.longitude}&key=${encodeURIComponent(this.apiKey)}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`Reverse geocoding failed: ${response.status}`);
    }

    const data = (await response.json()) as GeocodeResponse;
    if (data.status === 'ZERO_RESULTS') return null;
    if (data.status !== 'OK') {
      throw new Error(`Reverse geocoding failed: ${data.status}`);
    }

    const result = data.results?.[0];
    if (!result?.formatted_address) return null;
    return { name: placeNameFrom(result), address: result.formatted_address };
  }
}

export const googlePlacesService = new GooglePlacesService();
