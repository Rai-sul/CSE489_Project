import { apiClient } from '../utils/apiClient';
import { API_ENDPOINTS } from '../config/api.config';
import { ApiResponse, Pool, VehicleType, GenderPreference, PoolMatchSummary, PreviewStop, RouteStop, StopType, StoredRoute } from '../types';

export interface CreatePoolRequest {
  pickup_lat: number;
  pickup_lng: number;
  pickup_address?: string;
  pickup_name?: string;
  destination_lat: number;
  destination_lng: number;
  destination_address?: string;
  destination_name?: string;
  vehicle_type: VehicleType;
  gender_restriction?: GenderPreference;
}

// Search timing from server - single source of truth
export interface SearchTiming {
  elapsedSeconds?: number;
  remainingSeconds: number;
  phase: 'INITIAL' | 'EXTENDED' | 'EXPIRED';
  isExpired?: boolean;
  initialSeconds: number;
  extendedSeconds: number;
  totalSeconds: number;
}

export interface CreatePoolResponse {
  pool: Pool;
  ride?: {
    id: string;
    user_id: string;
    pickup_lat: number;
    pickup_lng: number;
    pickup_address?: string;
    dropoff_lat: number;
    dropoff_lng: number;
    dropoff_address?: string;
    status: string;
  };
  search_timing: {
    initial_seconds: number;
    extended_seconds: number;
    total_seconds: number;
    expires_at: string;
  };
}

export interface JoinPoolRequest {
  ride_id: string;
}

export interface JoinPoolResponse {
  pool_id: string;
  member_id: string;
  fare_per_person: number;
  current_passengers: number;
  /** The pool's stop order as saved with this join */
  stop_order: Array<{ ride_id: string; type: StopType; done_at?: string }>;
  your_extra_minutes: number;
  traffic_checked: boolean;
}

export interface SearchPoolsParams {
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  vehicle_type: VehicleType;
  gender_restriction?: GenderPreference;
}

export interface PoolSearchResult {
  pools: PoolMatchSummary[];
  alternatives: Array<{
    action: string;
    title: string;
    description: string;
    icon?: string;
    priority: number;
    metadata?: Record<string, any>;
  }>;
  analytics: {
    totalPoolsChecked: number;
    searchRadius: number;
    incompatibleReasons: Record<string, number>;
  };
  metadata: {
    hasNearbyPools: boolean;
    estimatedWaitTime?: number;
    peakHours?: Array<{ start: string; end: string }>;
  };
  has_matches: boolean;
  total_found: number;
  /** The server could not check the roads, so some pools may be missing */
  routing_unavailable?: boolean;
}

export interface GetPoolResponse {
  pool: Pool;
  search_timing: SearchTiming | null;
}

export interface PoolPreviewParams {
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  pickup_address?: string;
  pickup_name?: string;
  dropoff_address?: string;
  dropoff_name?: string;
}

export interface PoolPreviewResponse {
  poolId: string;
  memberCount: number;
  userEstimate: {
    fare: number;
    savings: number;
    durationMinutes: number;
    distanceKm: number;
    /** Minutes the pool adds to your own trip */
    extraMinutes: number;
  };
  /** Every stop in the planned order, yours included */
  stops: PreviewStop[];
  /** False when the times come from free-flow roads, not live traffic */
  trafficChecked: boolean;
}

export interface PoolFareResponse {
  poolId: string;
  farePerPerson: number;
  totalFare: number;
  memberCount: number;
  breakdown: {
    baseFare: number;
    distanceFare: number;
    timeFare: number;
    poolDiscount: number;
    fullPoolBonus: number;
    displayedFare: number;
    actualCharge: number;
    platformSurcharge: number;
    savings: number;
    farePerPerson: number;
  };
  memberFares: Array<{
    userId: string;
    fare: number;
    distanceKm: number;
    savings: number;
  }>;
  message: string;
}

// Combined Smart Route Types
/** Google Maps links for a pool's trip, in the stored order. */
export interface NavigationLinkResponse {
  poolId: string;
  nextStop: RouteStop | null;
  links: {
    /** The default: straight to the next stop, turn-by-turn */
    nextStop: { universal: string; android: string } | null;
    /** Every remaining stop, in order */
    wholeTrip: string | null;
    /** The rest of the trip to look at, from the first remaining stop */
    overview: string | null;
  };
  navigationUrl: string | null;
  platformLinks: { universal: string; android: string };
  orderedStops: RouteStop[];
}

export const poolService = {
  /**
   * Create a new pool as the first rider
   */
  async createPool(data: CreatePoolRequest): Promise<ApiResponse<CreatePoolResponse>> {
    return apiClient.post(API_ENDPOINTS.POOL.CREATE, data);
  },

  /**
   * Get pool details by ID
   */
  async getPoolById(poolId: string): Promise<ApiResponse<GetPoolResponse>> {
    return apiClient.get(API_ENDPOINTS.POOL.GET_BY_ID(poolId));
  },

  /**
   * Join an existing pool with your ride
   */
  async joinPool(poolId: string, data: JoinPoolRequest): Promise<ApiResponse<JoinPoolResponse>> {
    return apiClient.post(API_ENDPOINTS.POOL.JOIN(poolId), data);
  },

  /**
   * Leave a pool (before ride starts)
   */
  async leavePool(poolId: string): Promise<ApiResponse<{ message: string }>> {
    return apiClient.post(API_ENDPOINTS.POOL.LEAVE(poolId));
  },

  /**
   * Search for matching pools based on pickup and dropoff locations
   */
  async searchPools(params: SearchPoolsParams): Promise<ApiResponse<PoolSearchResult>> {
    return apiClient.get(API_ENDPOINTS.POOL.SEARCH, params);
  },

  /**
   * Preview pool details and user-specific estimate before joining
   */
  async getPoolPreview(poolId: string, params: PoolPreviewParams): Promise<ApiResponse<PoolPreviewResponse>> {
    return apiClient.get(API_ENDPOINTS.POOL.PREVIEW(poolId), params);
  },

  /**
   * The pool's stops in the stored order, with progress and road totals.
   * Members and the driver only.
   */
  async getPoolRoute(poolId: string): Promise<ApiResponse<StoredRoute>> {
    return apiClient.get(API_ENDPOINTS.POOL.ROUTE(poolId));
  },

  /**
   * Get recalculated fare for a pool
   */
  async getPoolFare(poolId: string): Promise<ApiResponse<PoolFareResponse>> {
    return apiClient.get(API_ENDPOINTS.POOL.FARE(poolId));
  },

  /**
   * Extend pool search to wider geographic area (additional H3 hexagons)
   * Called after initial 30-second search expires
   */
  async extendPoolSearch(poolId: string): Promise<ApiResponse<{ extended: boolean; new_search_radius: number }>> {
    return apiClient.post(API_ENDPOINTS.POOL.EXTEND_SEARCH(poolId));
  },

  /**
   * Complete pool search and transition to waiting for driver
   * Called when search timer expires and pool has 2+ passengers
   */
  async completePoolSearch(poolId: string): Promise<ApiResponse<{ completed: boolean; new_status?: string; passengers?: number }>> {
    return apiClient.post(API_ENDPOINTS.POOL.COMPLETE_SEARCH(poolId));
  },

  /**
   * Get FREE Google Maps navigation deep link
   * Opens Google Maps app with all waypoints - no API cost, uses native app
   * Both users and drivers can see all pickup/dropoff points
   */
  async getNavigationLink(poolId: string): Promise<ApiResponse<NavigationLinkResponse>> {
    return apiClient.get(API_ENDPOINTS.POOL.NAVIGATION_LINK(poolId));
  },
};
