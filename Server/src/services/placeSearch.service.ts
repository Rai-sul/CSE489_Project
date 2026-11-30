import { supabaseAdmin } from '../config/supabase';
import { logger } from '../utils/logger';
import { FoundAddress, googlePlacesService, GooglePlaceSuggestion, LatLng } from './googlePlaces.service';
import { MapsQuota, mapsQuota } from './mapsQuota.service';

/**
 * Place search and address lookup for riders. The user's own saved places and
 * recent trips answer first; Google is asked only when they can't, and only
 * within the daily caps. Google results are never stored.
 */

export type LocalPlace = {
  source: 'saved' | 'recent';
  name: string;
  address: string;
  latitude: number;
  longitude: number;
};

export type PlaceSuggestion = LocalPlace | ({ source: 'google' } & GooglePlaceSuggestion);

export interface SuggestionsResult {
  suggestions: PlaceSuggestion[];
  // True when a daily cap stopped a Google call; the results are local only.
  limited: boolean;
}

export interface PlaceLocationResult {
  location: LatLng | null;
  limited: boolean;
}

export interface AddressResult {
  address: FoundAddress | null;
  source: 'saved' | 'recent' | 'google' | null;
  limited: boolean;
}

interface PlacesClient {
  autocomplete(input: string, near?: LatLng): Promise<GooglePlaceSuggestion[]>;
  placeLocation(placeId: string): Promise<LatLng | null>;
  reverseGeocode(point: LatLng): Promise<FoundAddress | null>;
}

interface SavedPlaceRow {
  label: string;
  address: string;
  lat: number | string;
  lng: number | string;
}

interface RideRow {
  pickup_address: string | null;
  pickup_lat: number | string;
  pickup_lng: number | string;
  dropoff_address: string | null;
  dropoff_lat: number | string;
  dropoff_lng: number | string;
}

const MIN_GOOGLE_QUERY_LENGTH = 3;
const MAX_RECENT_PLACES = 5;
const RECENT_RIDES_TO_SCAN = 20;
// A saved place or recent trip this close to a GPS point answers an address lookup.
const NEARBY_METERS = 75;
// What the app sends when it had no address for a GPS pickup.
const PLACEHOLDER_ADDRESS = 'current location';

/** Saved places first, then distinct places from recent trips, newest first. */
export function toLocalPlaces(savedRows: SavedPlaceRow[], rideRows: RideRow[]): LocalPlace[] {
  const saved: LocalPlace[] = savedRows.map((row) => ({
    source: 'saved',
    name: row.label,
    address: row.address,
    latitude: Number(row.lat),
    longitude: Number(row.lng),
  }));

  const seen = new Set(saved.map((place) => place.address.trim().toLowerCase()));
  const recent: LocalPlace[] = [];
  const addRecent = (address: string | null, lat: number | string, lng: number | string) => {
    const key = address?.trim().toLowerCase();
    if (!address || !key || key === PLACEHOLDER_ADDRESS || seen.has(key)) return;
    if (recent.length >= MAX_RECENT_PLACES) return;
    seen.add(key);
    recent.push({
      source: 'recent',
      name: address.split(',')[0].trim(),
      address: address.trim(),
      latitude: Number(lat),
      longitude: Number(lng),
    });
  };

  for (const ride of rideRows) {
    addRecent(ride.dropoff_address, ride.dropoff_lat, ride.dropoff_lng);
    addRecent(ride.pickup_address, ride.pickup_lat, ride.pickup_lng);
  }

  return [...saved, ...recent];
}

async function loadLocalPlaces(userId: string): Promise<LocalPlace[]> {
  const [saved, rides] = await Promise.all([
    supabaseAdmin
      .from('saved_places')
      .select('label, address, lat, lng')
      .eq('user_id', userId)
      .order('created_at', { ascending: false }),
    supabaseAdmin
      .from('rides')
      .select('pickup_address, pickup_lat, pickup_lng, dropoff_address, dropoff_lat, dropoff_lng')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(RECENT_RIDES_TO_SCAN),
  ]);

  if (saved.error) throw saved.error;
  if (rides.error) throw rides.error;
  return toLocalPlaces(saved.data ?? [], rides.data ?? []);
}

function distanceMeters(a: LatLng, b: LatLng): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(b.latitude - a.latitude);
  const dLng = toRadians(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(a.latitude)) * Math.cos(toRadians(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

export class PlaceSearchService {
  private readonly localPlaces: (userId: string) => Promise<LocalPlace[]>;
  private readonly google: PlacesClient;
  private readonly quota: MapsQuota;

  constructor(deps: {
    localPlaces?: (userId: string) => Promise<LocalPlace[]>;
    google?: PlacesClient;
    quota?: MapsQuota;
  } = {}) {
    this.localPlaces = deps.localPlaces ?? loadLocalPlaces;
    this.google = deps.google ?? googlePlacesService;
    this.quota = deps.quota ?? mapsQuota;
  }

  async getSuggestions(userId: string, query: string, near?: LatLng): Promise<SuggestionsResult> {
    const local = await this.localPlaces(userId);
    const text = query.trim();
    if (!text) return { suggestions: local, limited: false };

    const needle = text.toLowerCase();
    const matches = local.filter((place) =>
      place.name.toLowerCase().includes(needle) || place.address.toLowerCase().includes(needle)
    );
    if (matches.length > 0 || text.length < MIN_GOOGLE_QUERY_LENGTH) {
      return { suggestions: matches, limited: false };
    }

    if (!this.quota.tryConsume(userId)) return { suggestions: [], limited: true };

    try {
      const found = await this.google.autocomplete(text, near);
      return {
        suggestions: found.map((suggestion) => ({ source: 'google' as const, ...suggestion })),
        limited: false,
      };
    } catch (error) {
      logger.warn('[PlaceSearch] Google autocomplete failed; returning local results', { error });
      return { suggestions: [], limited: false };
    }
  }

  async getPlaceLocation(userId: string, placeId: string): Promise<PlaceLocationResult> {
    if (!this.quota.tryConsume(userId)) return { location: null, limited: true };

    try {
      return { location: await this.google.placeLocation(placeId), limited: false };
    } catch (error) {
      logger.warn('[PlaceSearch] Google place details failed', { error });
      return { location: null, limited: false };
    }
  }

  async lookupAddress(userId: string, point: LatLng): Promise<AddressResult> {
    const local = await this.localPlaces(userId);
    const nearby = local
      .map((place) => ({ place, meters: distanceMeters(point, place) }))
      .filter(({ meters }) => meters <= NEARBY_METERS)
      .sort((a, b) => a.meters - b.meters)[0]?.place;
    if (nearby) {
      return { address: { name: nearby.name, address: nearby.address }, source: nearby.source, limited: false };
    }

    if (!this.quota.tryConsume(userId)) return { address: null, source: null, limited: true };

    try {
      const found = await this.google.reverseGeocode(point);
      return { address: found, source: found ? 'google' : null, limited: false };
    } catch (error) {
      logger.warn('[PlaceSearch] Google reverse geocoding failed', { error });
      return { address: null, source: null, limited: false };
    }
  }
}

export const placeSearchService = new PlaceSearchService();
