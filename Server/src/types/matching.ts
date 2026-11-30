// Pool matching: the engine's inputs and outputs, shared by the server and
// mirrored in both apps' types.

export type RejectionReason =
  | 'POOL_STATE_INVALID'
  | 'SEAT_UNAVAILABLE'
  | 'NO_ROAD_ROUTE'
  | 'INVALID_STOP_ORDER'
  | 'EXCESSIVE_RIDER_DELAY'
  | 'EXCESSIVE_ADDITIONAL_DRIVING'
  | 'ROUTING_UNAVAILABLE';

export type StopType = 'PICKUP' | 'DROPOFF';

export interface Stop {
  rideId: string;
  type: StopType;
}

/** One item of pools.stop_order as stored in the database. */
export interface StoredStop {
  ride_id: string;
  type: StopType;
  done_at?: string;
}

export interface RiderTiming {
  rideId: string;
  soloDurationSeconds: number;
  pooledDurationSeconds: number;
  extraSeconds: number;
}

export interface MatchResult {
  poolId: string;
  valid: boolean;
  rejectionReason?: RejectionReason;
  stopOrder: Stop[];
  totalDistanceMeters: number;
  totalDurationSeconds: number;
  riders: RiderTiming[];
  addedDrivingMeters: number;
  trafficChecked: boolean;
}

/**
 * OSRM table: durations (s) and distances (m), directed [from][to].
 * A null cell means there is no road route between the two points.
 */
export interface LegTable {
  durations: (number | null)[][];
  distances: (number | null)[][];
}

/** One leg of a Google traffic check, in stop order. */
export interface TrafficLeg {
  durationSeconds: number;
  staticDurationSeconds: number;
  distanceMeters: number;
}
