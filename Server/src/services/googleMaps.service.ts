/**
 * Google Maps integration.
 *
 * ---------------------------------------------------------------------------
 * COST MODEL — every `fetch` in this file is a billed request.
 * ---------------------------------------------------------------------------
 * Two Google products are used, and they are NOT interchangeable:
 *
 *  1. Directions API (`this.baseUrl`)            — `getRoute`, `getBestRouteWithTraffic`
 *  2. Routes API     (`this.routesBaseUrl`)      — `computeLegDurations`
 *     (the traffic check for pool-matching finalists)
 *
 * Every billable method is fronted by a cache, and the read-through helpers
 * (`getRoute`, `getBestRouteWithTraffic`, `getDistance`) additionally collapse
 * concurrent identical requests via `dedupe()` so that N callers asking for the
 * same route at the same moment produce exactly one billed call.
 *
 * Cache key rules — these matter, do not "simplify" them:
 *  - Anything returning GEOMETRY (a polyline) must key on EXACT coordinates and
 *    the full option set. Two trips that merely share a coarse H3 cell do not
 *    share a road route, and reusing a polyline across them draws a visibly
 *    wrong line on the map.
 *  - Only `getDistance` may key on coarse H3 cells, because it returns scalars
 *    (distance/duration) where cell-level approximation is acceptable.
 *  - Never cache a failure. A `null` result means the provider was unavailable;
 *    pinning that for the whole TTL would extend a transient outage.
 *
 * The Routes API traffic check has no cache of its own: pool matching caches
 * its result per pool, member set and rider for MATCH_GOOGLE_REUSE_SECONDS.
 *
 * ---------------------------------------------------------------------------
 * ADDING A NEW BILLED CALL
 * ---------------------------------------------------------------------------
 * Wrap it in `readThrough()` with a key built from `encodeLocation()`, pick the
 * TTL from the constants below, and return `null` on failure so the caller can
 * fall back instead of caching an error.
 */
import { Location, TrafficLeg } from "../types";
import { config } from "../config/env";
import { unifiedCacheService } from "./unifiedCache.service";
import { h3Utils, H3_RESOLUTION } from "../utils/h3.utils";
import { encodeLocation, resolveTrafficLevel } from "../utils/helper";

// SUPER COST-EFFECTIVE: Extended cache TTLs to minimize API costs
// Traffic-aware route cache: 10 minutes (was 5 min) - traffic data still fresh enough
const ROUTE_CACHE_TTL = 600;
// Simple distance cache TTL: 2 hours (distance doesn't change)
const DISTANCE_CACHE_TTL = 7200;
// Google Maps URLs open in the Maps app, which takes at most 9 waypoints.
const MAX_MAPS_WAYPOINTS = 9;
// A traffic check slower than this counts as failed (and starts the back-off).
const TRAFFIC_CHECK_TIMEOUT_MS = 5000;

// ============================================
// GOOGLE MAPS API TYPES
// ============================================

export interface GoogleMapsRoute {
  distance: number; // Distance in kilometers
  duration: number; // Duration in minutes (base, without traffic)
  durationInTraffic: number; // Duration in minutes (with current traffic)
  geometry: {
    encoded: string; // Encoded polyline for map display
    coordinates: Array<{ lat: number; lng: number }>; // Decoded coordinates
  };
  bounds: {
    northeast: Location;
    southwest: Location;
  };
  steps?: RouteStep[]; // Turn-by-turn directions (optional)
  legs?: GoogleMapsRouteLeg[]; // Whole stop-to-stop legs in request order
  summary?: string; // Route summary (e.g., "via Mirpur Road")
  trafficLevel: 'low' | 'moderate' | 'high'; // Traffic level based on duration difference
}

export interface GoogleMapsRouteLeg {
  distance: number; // kilometers
  duration: number; // traffic-aware minutes
  baseDuration: number; // minutes without traffic
  polyline: string;
}

export type RoutesApiFailureReason =
  | 'SERVICE_DISABLED'
  | 'PERMISSION_DENIED'
  | 'RATE_LIMITED'
  | 'INVALID_REQUEST'
  | 'NETWORK_ERROR'
  | 'MALFORMED_RESPONSE';

export interface RoutesApiFailure {
  reason: RoutesApiFailureReason;
  status?: number;
  retryAt: number;
}

export interface RouteStep {
  distance: number; // Distance in km
  duration: number; // Duration in minutes
  instruction: string; // Human-readable instruction
  polyline: string; // Encoded polyline for this step
}

export interface AlternativeRoute {
  distance: number; // km
  duration: number; // minutes without traffic
  durationInTraffic: number; // minutes with traffic
  summary: string;
  trafficLevel: 'low' | 'moderate' | 'high';
  geometry: {
    encoded: string;
    coordinates: Array<{ lat: number; lng: number }>;
  };
}

export interface GoogleMapsDirectionsResponse {
  routes: Array<{
    legs: Array<{
      distance: { value: number; text: string }; // Distance in meters
      duration: { value: number; text: string }; // Duration in seconds (base)
      duration_in_traffic?: { value: number; text: string }; // Duration with traffic
      steps: Array<{
        distance: { value: number; text: string };
        duration: { value: number; text: string };
        html_instructions: string;
        polyline: { points: string };
      }>;
      start_location: { lat: number; lng: number };
      end_location: { lat: number; lng: number };
    }>;
    overview_polyline: { points: string };
    bounds: {
      northeast: { lat: number; lng: number };
      southwest: { lat: number; lng: number };
    };
    summary: string; // Route summary
  }>;
  status: string;
  error_message?: string;
}

/** One route option inside a Directions API response. */
type DirectionsRoute = GoogleMapsDirectionsResponse["routes"][number];
/** One stop-to-stop leg inside a Directions API route. */
type DirectionsLeg = DirectionsRoute["legs"][number];

export interface BestRouteResult {
  bestRoute: GoogleMapsRoute;
  alternativeRoutes: AlternativeRoute[];
  selectedReason: string; // Why this route was selected
}

interface RoutesApiResponse {
  routes?: Array<{
    legs?: Array<{
      distanceMeters?: number;
      duration?: string;
      staticDuration?: string;
    }>;
  }>;
}

// ============================================
// GOOGLE MAPS SERVICE
// ============================================

export class GoogleMapsService {
  private readonly baseUrl =
    "https://maps.googleapis.com/maps/api/directions/json";
  private readonly routesBaseUrl = "https://routes.googleapis.com";
  private readonly apiKey: string;
  private routesApiFailure: RoutesApiFailure | null = null;

  /** Collapses concurrent identical requests so they share one billed call. */
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor() {
    this.apiKey = config.googleMaps.apiKey;
    if (!this.apiKey) {
      console.warn(
        "[GoogleMapsService] Warning: GOOGLE_MAPS_API_KEY not configured. Google Maps features will be disabled."
      );
    }
  }

  // ==========================================
  // COST CONTROL HELPERS
  // ==========================================

  /**
   * Run `fetcher` at most once per key across all concurrent callers.
   * The promise is removed as soon as it settles, so a later call re-fetches.
   */
  private dedupe<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
    const pending = this.inFlight.get(key) as Promise<T> | undefined;
    if (pending) return pending;

    const request = fetcher().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }

  /**
   * Cache-first wrapper around a billed call.
   *
   * Only successful (non-null) results are stored: caching a failure would turn
   * a momentary provider outage into a TTL-long one.
   */
  private async readThrough<T>(
    cacheKey: string,
    ttlSeconds: number,
    fetcher: () => Promise<T | null>
  ): Promise<T | null> {
    const cached = await unifiedCacheService.get<T>(cacheKey);
    if (cached) return cached;

    return this.dedupe(cacheKey, async () => {
      // Re-check after winning the dedupe race: an earlier caller may have
      // populated the cache while this one was queued behind it.
      const fresh = await unifiedCacheService.get<T>(cacheKey);
      if (fresh) return fresh;

      const value = await fetcher();
      if (value !== null) {
        await unifiedCacheService.set(cacheKey, value, ttlSeconds);
      }
      return value;
    });
  }

  getRoutesApiFailure(): RoutesApiFailure | null {
    return this.routesApiFailure ? { ...this.routesApiFailure } : null;
  }

  private canRequestRoutes(): boolean {
    return !this.routesApiFailure || Date.now() >= this.routesApiFailure.retryAt;
  }

  /** A traffic check may call Google now: a key is set and no failure is cooling down. */
  isTrafficCheckAvailable(): boolean {
    return !!this.apiKey && this.canRequestRoutes();
  }

  /**
   * Traffic times for one frozen stop order, in a single computeRoutes request:
   * TRAFFIC_AWARE, leg durations and distances only (no polyline), and never
   * reordered. Every stop is a kerb-side stopover, so Google times the same
   * stops OSRM did. Null when the call fails or its legs don't match the
   * stops; a failure starts the back-off.
   */
  async computeLegDurations(orderedStops: Location[]): Promise<TrafficLeg[] | null> {
    if (!this.apiKey || orderedStops.length < 2 || !this.canRequestRoutes()) return null;

    const asStop = (location: Location) => ({
      location: { latLng: { latitude: location.latitude, longitude: location.longitude } },
      sideOfRoad: true,
      vehicleStopover: true,
    });

    // A hung call would hold the join past the app's own timeout.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TRAFFIC_CHECK_TIMEOUT_MS);
    try {
      const response = await fetch(`${this.routesBaseUrl}/directions/v2:computeRoutes`, {
        signal: controller.signal,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask': 'routes.legs.duration,routes.legs.staticDuration,routes.legs.distanceMeters',
        },
        body: JSON.stringify({
          origin: asStop(orderedStops[0]),
          destination: asStop(orderedStops[orderedStops.length - 1]),
          intermediates: orderedStops.slice(1, -1).map(asStop),
          travelMode: 'DRIVE',
          routingPreference: 'TRAFFIC_AWARE',
          computeAlternativeRoutes: false,
        }),
      });

      if (!response.ok) {
        const responseText = await response.text();
        this.recordRoutesApiFailure(response.status, responseText);
        console.error(`[GoogleMapsService] Traffic check error: ${response.status} ${responseText}`);
        return null;
      }

      const legs = ((await response.json()) as RoutesApiResponse).routes?.[0]?.legs;
      if (!Array.isArray(legs) || legs.length !== orderedStops.length - 1) {
        this.recordRoutesApiFailure(response.status);
        console.error('[GoogleMapsService] Traffic check returned legs that do not match the stops');
        return null;
      }

      this.routesApiFailure = null;
      return legs.map((leg) => ({
        durationSeconds: this.parseGoogleDuration(leg.duration),
        staticDurationSeconds: this.parseGoogleDuration(leg.staticDuration ?? leg.duration),
        distanceMeters: leg.distanceMeters ?? 0,
      }));
    } catch (error) {
      this.recordRoutesApiFailure(null);
      console.error('[GoogleMapsService] Traffic check failed:', error);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Starts the back-off after a failed Routes call. status null is a network
   * error; a 2xx means the response was unusable.
   */
  private recordRoutesApiFailure(status: number | null, responseText = ''): void {
    const normalized = responseText.toUpperCase();
    let reason: RoutesApiFailureReason;
    let cooldownMs: number;

    if (status === null) {
      reason = 'NETWORK_ERROR';
      cooldownMs = 30_000;
    } else if (status >= 200 && status < 300) {
      reason = 'MALFORMED_RESPONSE';
      cooldownMs = 60_000;
    } else if (normalized.includes('SERVICE_DISABLED')) {
      reason = 'SERVICE_DISABLED';
      cooldownMs = 30 * 60_000;
    } else if (status === 403) {
      reason = 'PERMISSION_DENIED';
      cooldownMs = 30 * 60_000;
    } else if (status === 429) {
      reason = 'RATE_LIMITED';
      cooldownMs = 60_000;
    } else if (status >= 500) {
      reason = 'NETWORK_ERROR';
      cooldownMs = 30_000;
    } else {
      reason = 'INVALID_REQUEST';
      cooldownMs = 5 * 60_000;
    }

    this.routesApiFailure = {
      reason,
      ...(status !== null ? { status } : {}),
      retryAt: Date.now() + cooldownMs,
    };
  }

  /**
   * Get route between two points using Google Maps Directions API
   * Now includes traffic-aware duration
   *
   * @param origin - Starting location
   * @param destination - Ending location
   * @param options - Optional route options
   * @returns Route information with distance, duration, and geometry
   */
  async getRoute(
    origin: Location,
    destination: Location,
    options: {
      mode?: "driving" | "walking" | "transit";
      alternatives?: boolean;
      avoid?: string[];
      waypoints?: Location[];
      trafficModel?: "best_guess" | "pessimistic" | "optimistic";
    } = {}
  ): Promise<GoogleMapsRoute | null> {
    if (!this.apiKey) {
      console.warn(
        "[GoogleMapsService] Google Maps API key not configured. Returning null."
      );
      return null;
    }

    // Geometry is part of the result, so the key must pin the exact stops and
    // every option that can change the road choice.
    const cacheKey = [
      'route:directions:v1',
      encodeLocation(origin),
      encodeLocation(destination),
      options.mode || 'driving',
      (options.alternatives || false).toString(),
      options.trafficModel || 'best_guess',
      (options.waypoints || []).map((wp) => encodeLocation(wp)).join('|') || 'none',
      (options.avoid || []).join('|') || 'none',
    ].join(':');

    return this.readThrough(cacheKey, ROUTE_CACHE_TTL, async () => {
      try {
        const url = this.buildDirectionsUrl(origin, destination, {
          mode: options.mode || "driving",
          alternatives: options.alternatives || false,
          trafficModel: options.trafficModel || "best_guess",
          waypoints: options.waypoints,
          avoid: options.avoid,
        });

        const response = await fetch(url);
        const data = (await response.json()) as GoogleMapsDirectionsResponse;

        if (data.status !== "OK") {
          console.error(
            `[GoogleMapsService] API error: ${data.status} - ${
              data.error_message || "Unknown error"
            }`
          );
          return null;
        }

        if (!data.routes || data.routes.length === 0) {
          console.warn("[GoogleMapsService] No routes found");
          return null;
        }

        // Use the first route (best route by Google's algorithm)
        const route = data.routes[0];
        const totals = this.sumDirectionsLegs(route.legs);

        return {
          distance: totals.distanceMeters / 1000, // Convert meters to kilometers
          duration: Math.round(totals.durationSeconds / 60), // Convert seconds to minutes
          durationInTraffic: Math.round(totals.durationInTrafficSeconds / 60), // With traffic
          geometry: {
            encoded: route.overview_polyline.points,
            // Decode polyline using custom implementation
            coordinates: this.decodePolyline(route.overview_polyline.points),
          },
          bounds: this.toBounds(route.bounds),
          steps: this.toRouteSteps(route.legs[0]), // For single-leg routes
          legs: route.legs.map((routeLeg) => ({
            distance: routeLeg.distance.value / 1000,
            duration: (routeLeg.duration_in_traffic?.value ?? routeLeg.duration.value) / 60,
            baseDuration: routeLeg.duration.value / 60,
            polyline: '',
          })),
          summary: route.summary,
          trafficLevel: resolveTrafficLevel(
            totals.durationSeconds,
            totals.durationInTrafficSeconds
          ),
        };
      } catch (error) {
        console.error("[GoogleMapsService] Error fetching route:", error);
        return null;
      }
    });
  }

  /**
   * Get the best route considering traffic from multiple alternatives
   * Selects the route with minimum travel time in current traffic conditions
   *
   * @param origin - Starting location
   * @param destination - Ending location
   * @param waypoints - Optional intermediate stops
   * @returns Best route and alternatives with traffic info
   */
  async getBestRouteWithTraffic(
    origin: Location,
    destination: Location,
    waypoints?: Location[]
  ): Promise<BestRouteResult | null> {
    // Geometry and waypoint order are exact inputs. Never reuse a polyline
    // merely because another trip happened to share coarse H3 cells.
    let cacheKey = `route:best:v2:${encodeLocation(origin)}:${encodeLocation(destination)}`;
    if (waypoints && waypoints.length > 0) {
      const waypointsKey = waypoints.map((wp) => encodeLocation(wp)).join('|');
      cacheKey += `:${waypointsKey}`;
    }

    // Try to get from cache first (saves API cost)
    const cachedRoute = await unifiedCacheService.get<BestRouteResult>(cacheKey);
    if (cachedRoute) {
      console.log(`[GoogleMapsService] Cache HIT for route ${cacheKey} - saved 1.2 BDT`);
      return cachedRoute;
    }

    if (!this.apiKey) {
      console.warn(
        "[GoogleMapsService] Google Maps API key not configured. Returning null."
      );
      return null;
    }

    return this.dedupe(cacheKey, async () => {
      try {
        const url = this.buildDirectionsUrl(origin, destination, {
          mode: "driving",
          alternatives: true, // Get multiple route options
          trafficModel: "best_guess",
          waypoints,
          optimizeWaypoints: true, // Optimize waypoint order
        });

        const response = await fetch(url);
        const data = (await response.json()) as GoogleMapsDirectionsResponse;

        if (data.status !== "OK") {
          console.error(
            `[GoogleMapsService] API error: ${data.status} - ${
              data.error_message || "Unknown error"
            }`
          );
          return null;
        }

        if (!data.routes || data.routes.length === 0) {
          console.warn("[GoogleMapsService] No routes found");
          return null;
        }

        // Parse all routes and find the best one.
        // `source` keeps each parsed route tied to the exact Google route it came
        // from. Do NOT re-find it by `summary` after sorting: Google regularly
        // returns several alternatives sharing one summary ("via Airport Road"),
        // and matching on that string can attach another route's turn-by-turn
        // steps to this route's distance, duration and polyline.
        const parsedRoutes = data.routes.map((route) => {
          const totals = this.sumDirectionsLegs(route.legs);

          return {
            distance: totals.distanceMeters / 1000,
            duration: Math.round(totals.durationSeconds / 60),
            durationInTraffic: Math.round(totals.durationInTrafficSeconds / 60),
            summary: route.summary,
            trafficLevel: resolveTrafficLevel(
              totals.durationSeconds,
              totals.durationInTrafficSeconds
            ),
            geometry: {
              encoded: route.overview_polyline.points,
              coordinates: this.decodePolyline(route.overview_polyline.points),
            },
            bounds: route.bounds,
            legs: route.legs,
            source: route,
          };
        });

        // Sort by duration in traffic (ascending) to find best route
        parsedRoutes.sort((a, b) => a.durationInTraffic - b.durationInTraffic);

        const bestRouteData = parsedRoutes[0];

        // Build best route
        const bestRoute: GoogleMapsRoute = {
          distance: bestRouteData.distance,
          duration: bestRouteData.duration,
          durationInTraffic: bestRouteData.durationInTraffic,
          geometry: bestRouteData.geometry,
          bounds: this.toBounds(bestRouteData.bounds),
          steps: this.toRouteSteps(bestRouteData.source.legs[0]),
          summary: bestRouteData.summary,
          trafficLevel: bestRouteData.trafficLevel,
        };

        // Build alternative routes (excluding the best one)
        const alternativeRoutes: AlternativeRoute[] = parsedRoutes.slice(1).map((route) => ({
          distance: route.distance,
          duration: route.duration,
          durationInTraffic: route.durationInTraffic,
          summary: route.summary,
          trafficLevel: route.trafficLevel,
          geometry: route.geometry,
        }));

        const result: BestRouteResult = {
          bestRoute,
          alternativeRoutes,
          selectedReason: this.describeRouteSelection(bestRoute, alternativeRoutes),
        };

        // ========================================
        // COST OPTIMIZATION: Cache the result
        // 5-minute TTL balances freshness vs cost savings
        // ========================================
        await unifiedCacheService.set(cacheKey, result, ROUTE_CACHE_TTL);
        console.log(`[GoogleMapsService] Cached route ${cacheKey} for ${ROUTE_CACHE_TTL}s`);

        return result;
      } catch (error) {
        console.error("[GoogleMapsService] Error fetching best route:", error);
        return null;
      }
    });
  }

  /** Human-readable explanation of why `bestRoute` beat the alternatives. */
  private describeRouteSelection(
    bestRoute: GoogleMapsRoute,
    alternativeRoutes: AlternativeRoute[]
  ): string {
    let selectedReason = `Fastest route via ${bestRoute.summary}`;

    if (alternativeRoutes.length > 0) {
      const timeSaved = alternativeRoutes[0].durationInTraffic - bestRoute.durationInTraffic;
      if (timeSaved > 0) {
        selectedReason += ` (${timeSaved} min faster than alternatives)`;
      }
    }

    if (bestRoute.trafficLevel === 'low') {
      selectedReason += ' - Light traffic';
    } else if (bestRoute.trafficLevel === 'high') {
      selectedReason += ' - Heavy traffic, but still fastest';
    }

    return selectedReason;
  }

  // ==========================================
  // DIRECTIONS API PARSING
  // ==========================================

  /**
   * Build a Directions API request URL.
   *
   * `optimizeWaypoints` sends Google the `optimize:true` prefix, which lets it
   * REORDER the stops. Callers that have already decided the stop order (the
   * pool optimizer, for instance) must leave it off or their precedence
   * constraints will be silently discarded.
   */
  private buildDirectionsUrl(
    origin: Location,
    destination: Location,
    options: {
      mode: string;
      alternatives: boolean;
      trafficModel: string;
      waypoints?: Location[];
      optimizeWaypoints?: boolean;
      avoid?: string[];
    }
  ): string {
    const asParam = (location: Location) => `${location.latitude},${location.longitude}`;

    const params = new URLSearchParams({
      origin: asParam(origin),
      destination: asParam(destination),
      key: this.apiKey,
      mode: options.mode,
      alternatives: options.alternatives.toString(),
      language: "en",
      units: "metric",
      // Request traffic-aware duration by setting departure_time to now
      departure_time: "now",
      traffic_model: options.trafficModel,
    });

    if (options.waypoints && options.waypoints.length > 0) {
      const waypointsStr = options.waypoints.map(asParam).join("|");
      params.append(
        "waypoints",
        options.optimizeWaypoints ? `optimize:true|${waypointsStr}` : waypointsStr
      );
    }

    if (options.avoid && options.avoid.length > 0) {
      params.append("avoid", options.avoid.join("|"));
    }

    return `${this.baseUrl}?${params.toString()}`;
  }

  /**
   * Total a Directions route across all of its legs.
   * Legs without live traffic data fall back to their base duration.
   */
  private sumDirectionsLegs(legs: DirectionsLeg[]): {
    distanceMeters: number;
    durationSeconds: number;
    durationInTrafficSeconds: number;
  } {
    return {
      distanceMeters: legs.reduce((sum, leg) => sum + leg.distance.value, 0),
      durationSeconds: legs.reduce((sum, leg) => sum + leg.duration.value, 0),
      durationInTrafficSeconds: legs.reduce(
        (sum, leg) => sum + (leg.duration_in_traffic?.value || leg.duration.value),
        0
      ),
    };
  }

  /** Convert a leg's raw Google steps into turn-by-turn instructions. */
  private toRouteSteps(leg: DirectionsLeg): RouteStep[] {
    return leg.steps.map((step) => ({
      distance: step.distance.value / 1000, // Convert to km
      duration: step.duration.value / 60, // Convert to minutes
      instruction: this.stripHtmlTags(step.html_instructions),
      polyline: step.polyline.points,
    }));
  }

  /** Convert Google's `{lat,lng}` bounds into the app's `{latitude,longitude}` shape. */
  private toBounds(bounds: DirectionsRoute["bounds"]): GoogleMapsRoute["bounds"] {
    return {
      northeast: {
        latitude: bounds.northeast.lat,
        longitude: bounds.northeast.lng,
      },
      southwest: {
        latitude: bounds.southwest.lat,
        longitude: bounds.southwest.lng,
      },
    };
  }

  /**
   * Calculate traffic level based on duration difference
   */
  private parseGoogleDuration(value?: string): number {
    if (!value) return 0;
    const seconds = Number.parseFloat(value.replace(/s$/, ''));
    return Number.isFinite(seconds) ? seconds : 0;
  }

  private calculateBounds(coordinates: Array<{ lat: number; lng: number }>): {
    northeast: Location;
    southwest: Location;
  } {
    if (coordinates.length === 0) {
      return {
        northeast: { latitude: 0, longitude: 0 },
        southwest: { latitude: 0, longitude: 0 },
      };
    }

    let minLat = coordinates[0].lat;
    let maxLat = coordinates[0].lat;
    let minLng = coordinates[0].lng;
    let maxLng = coordinates[0].lng;
    for (const coordinate of coordinates.slice(1)) {
      minLat = Math.min(minLat, coordinate.lat);
      maxLat = Math.max(maxLat, coordinate.lat);
      minLng = Math.min(minLng, coordinate.lng);
      maxLng = Math.max(maxLng, coordinate.lng);
    }

    return {
      northeast: { latitude: maxLat, longitude: maxLng },
      southwest: { latitude: minLat, longitude: minLng },
    };
  }

  /**
   * Get distance and duration between two points (simplified version)
   * COST OPTIMIZED: Uses 1-hour cache since distance doesn't change
   *
   * @param origin - Starting location
   * @param destination - Ending location
   * @returns Object with distance (km) and duration (minutes)
   */
  async getDistance(
    origin: Location,
    destination: Location
  ): Promise<{ distance: number; duration: number; durationInTraffic: number } | null> {
    // Use H3 for cache key - groups nearby points for more cache hits.
    // Safe here (unlike the geometry-returning methods) because only scalars
    // are returned, so cell-level approximation is acceptable.
    const originH3 = h3Utils.latLngToH3(origin, H3_RESOLUTION.DESTINATION);
    const destH3 = h3Utils.latLngToH3(destination, H3_RESOLUTION.DESTINATION);
    const cacheKey = `route:distance:${originH3}:${destH3}`;

    // Cache for 2 hours (distance doesn't change)
    return this.readThrough(cacheKey, DISTANCE_CACHE_TTL, async () => {
      const route = await this.getRoute(origin, destination);
      if (!route) {
        return null;
      }

      return {
        distance: route.distance,
        duration: route.duration,
        durationInTraffic: route.durationInTraffic,
      };
    });
  }

  /**
   * Decode Google Maps polyline string to coordinates
   *
   * @param encoded - Encoded polyline string
   * @returns Array of coordinate objects
   */
  private decodePolyline(encoded: string): Array<{ lat: number; lng: number }> {
    const coordinates: Array<{ lat: number; lng: number }> = [];
    let index = 0;
    const len = encoded.length;
    let lat = 0;
    let lng = 0;

    while (index < len) {
      let shift = 0;
      let result = 0;
      let byte: number;

      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);

      const deltaLat = result & 1 ? ~(result >> 1) : result >> 1;
      lat += deltaLat;

      shift = 0;
      result = 0;

      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);

      const deltaLng = result & 1 ? ~(result >> 1) : result >> 1;
      lng += deltaLng;

      coordinates.push({
        lat: lat * 1e-5,
        lng: lng * 1e-5,
      });
    }

    return coordinates;
  }

  /**
   * Strip HTML tags from instructions
   *
   * @param html - HTML string
   * @returns Plain text
   */
  private stripHtmlTags(html: string): string {
    return html.replace(/<[^>]*>/g, "").trim();
  }

  /**
   * Straight to one stop, with no origin: Google Maps then starts turn-by-turn
   * from the phone. The Android intent does the same without a browser hop.
   */
  buildNextStopLinks(stop: Location): { universal: string; android: string } {
    const at = `${stop.latitude},${stop.longitude}`;
    return {
      universal: `https://www.google.com/maps/dir/?api=1&destination=${at}&travelmode=driving&dir_action=navigate`,
      android: `google.navigation:q=${at}&mode=d`,
    };
  }

  /**
   * Every remaining stop in order, with no origin, so Google Maps drives from
   * the phone. The Maps app takes at most 9 waypoints; the intent takes none.
   */
  buildWholeTripLink(remaining: Location[]): string | null {
    if (remaining.length === 0) return null;
    return `${this.directionsLink(null, remaining)}&dir_action=navigate`;
  }

  /** A rider's view of the rest of the trip, starting at the first remaining stop. */
  buildOverviewLink(remaining: Location[]): string | null {
    if (remaining.length === 0) return null;
    return remaining.length === 1 ? this.directionsLink(null, remaining) : this.directionsLink(remaining[0], remaining.slice(1));
  }

  private directionsLink(origin: Location | null, stops: Location[]): string {
    const at = (point: Location) => `${point.latitude},${point.longitude}`;
    const waypoints = stops.slice(0, -1).slice(0, MAX_MAPS_WAYPOINTS);
    return 'https://www.google.com/maps/dir/?api=1'
      + (origin ? `&origin=${at(origin)}` : '')
      + `&destination=${at(stops[stops.length - 1])}`
      + (waypoints.length > 0 ? `&waypoints=${waypoints.map(at).join('%7C')}` : '')
      + '&travelmode=driving';
  }

  /**
   * Check if Google Maps API is configured and available
   *
   * @returns true if API key is configured
   */
  isAvailable(): boolean {
    return !!this.apiKey;
  }
}

export const googleMapsService = new GoogleMapsService();
