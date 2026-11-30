/**
 * The stored trip: a pool's stop order as pools.stop_order keeps it (the
 * default order when none fits), each stop's place and progress, and the road
 * totals along it from OSRM.
 *
 * There is no route geometry: the apps draw numbered pins, and the Google
 * Maps app picks the roads while the driver drives.
 */
import { Location, PoolStatus, Stop, StopType, StoredStop, VehicleType } from '../types';
import { supabaseAdmin } from '../config/supabase';
import { osrmService } from './osrm.service';
import { byJoinTime, defaultStopOrder, evaluateOrder, isValidStopOrder, parseStoredStops, tableLayout } from '../utils/stopOrder';
import { logger } from '../utils/logger';

export interface RouteStop {
  /** 1-based position in the trip */
  order: number;
  rideId: string;
  userId: string;
  type: StopType;
  name: string;
  address: string | null;
  location: Location;
  done: boolean;
  isCurrentUser: boolean;
}

export interface RouteTotals {
  distanceKm: number;
  durationMinutes: number;
}

export interface StoredRoute {
  poolId: string;
  poolStatus: PoolStatus;
  stops: RouteStop[];
  /** order of the first stop not yet done; null once every stop is done */
  nextStopOrder: number | null;
  totals: RouteTotals | null;
}

/** A stop as a rider sees it before joining: no progress yet. */
export type PreviewStop = Omit<RouteStop, 'done'>;

/** The viewer is neither an active member of the pool nor its driver. */
export class NotPoolMemberError extends Error {
  readonly code = 'NOT_MEMBER';

  constructor(message = 'You are not a member of this pool') {
    super(message);
    this.name = 'NotPoolMemberError';
  }
}

/**
 * Extracts a user-friendly location name from an address string.
 * If the stored address is already a place name (short, no street number pattern),
 * returns it as-is. Otherwise, extracts the first meaningful part.
 *
 * Examples:
 * - "East West University" → "East West University" (already a name)
 * - "North South University, Bashundhara, Dhaka" → "North South University"
 * - "123 Main Street, Gulshan 2, Dhaka" → "Gulshan 2" (extracts area name)
 * - "House 45, Road 12, Banani, Dhaka 1213" → "Banani"
 */
export function extractLocationName(address: string | null | undefined): string {
  if (!address) return 'Location';

  const trimmed = address.trim();

  // If it's short (under 40 chars) and doesn't look like an address, it's likely a name
  // Address patterns: starts with number, contains "Road", "Street", "House", etc.
  const addressPatterns = /^(\d+|House|Plot|Flat|Road|Street|Block|Sector)\s/i;
  if (trimmed.length <= 40 && !addressPatterns.test(trimmed) && !trimmed.includes(',')) {
    return trimmed;
  }

  // Split by comma and find the first meaningful part
  const parts = trimmed.split(',').map(p => p.trim()).filter(p => p.length > 0);

  if (parts.length === 0) return 'Location';

  // Check each part for meaningful location name (not a street number or generic address component)
  for (const part of parts) {
    // Skip parts that look like street addresses (start with numbers or have house/road/street)
    if (/^(\d+|House|Plot|Flat)\s/i.test(part)) continue;
    // Skip parts that are just postal codes (4-6 digits)
    if (/^\d{4,6}$/.test(part)) continue;
    // Skip parts that look like "Road 12" or "Street 45"
    if (/^(Road|Street|Block|Sector)\s+\d+/i.test(part)) continue;
    // Skip "Bangladesh" or "Dhaka" alone as they're too generic
    if (/^(Bangladesh|Dhaka)$/i.test(part)) continue;

    // This part looks like a meaningful location name
    return part;
  }

  // Fallback: return first part, limited length
  return parts[0].substring(0, 40);
}

/** OSRM metres and seconds as the fare takes them: km to 0.1, whole minutes. */
export function toRouteTotals(totals: { distanceMeters: number; durationSeconds: number }): RouteTotals {
  return {
    distanceKm: Math.round(totals.distanceMeters / 100) / 10,
    durationMinutes: Math.round(totals.durationSeconds / 60),
  };
}

interface TripMember {
  rideId: string;
  userId: string;
  joinedAt: string;
  pickup: Location;
  dropoff: Location;
  pickupAddress: string | null;
  dropoffAddress: string | null;
}

interface TripPool {
  id: string;
  status: PoolStatus;
  driver_id: string | null;
  vehicle_type: VehicleType;
  stop_order: unknown;
}

const TRIP_SELECT =
  'id, status, driver_id, vehicle_type, stop_order, pool_members(ride_id, user_id, joined_at, left_at, rides(pickup_lat, pickup_lng, pickup_address, dropoff_lat, dropoff_lng, dropoff_address))';

const stopKey = (rideId: string, type: StopType) => `${rideId}:${type}`;

/** done_at of every well-formed stored stop, whether or not the whole list is usable. */
function recordedProgress(value: unknown): Map<string, string> {
  const done = new Map<string, string>();
  if (!Array.isArray(value)) return done;
  for (const item of value) {
    const { ride_id, type, done_at } = (item ?? {}) as Record<string, unknown>;
    if (typeof ride_id === 'string' && (type === 'PICKUP' || type === 'DROPOFF') && typeof done_at === 'string') {
      done.set(stopKey(ride_id, type), done_at);
    }
  }
  return done;
}

export class SmartRouteService {
  /**
   * The pool's trip for one viewer. Only its active members and its driver
   * may see it (NotPoolMemberError otherwise); null when there is no such
   * pool. Road totals are added on request and are null when OSRM can't
   * answer.
   */
  async getStoredRoute(poolId: string, viewerId: string, opts: { withTotals?: boolean } = {}): Promise<StoredRoute | null> {
    const trip = await this.loadTrip(poolId);
    if (!trip) return null;
    const { pool, members } = trip;

    if (!members.some((member) => member.userId === viewerId) && pool.driver_id !== viewerId) {
      throw new NotPoolMemberError();
    }

    const stored = parseStoredStops(pool.stop_order);
    const order = this.orderFor(stored, members);
    // Progress is kept per stop, so it survives a fallback to the default order,
    // even from a malformed list (mark_pool_stop_done reads it the same way).
    const doneAt = recordedProgress(pool.stop_order);
    const byRide = new Map(members.map((member) => [member.rideId, member]));

    const stops = order.map((stop, index): RouteStop => {
      const member = byRide.get(stop.rideId)!;
      const isPickup = stop.type === 'PICKUP';
      const address = isPickup ? member.pickupAddress : member.dropoffAddress;
      return {
        order: index + 1,
        rideId: stop.rideId,
        userId: member.userId,
        type: stop.type,
        name: extractLocationName(address),
        address,
        location: isPickup ? member.pickup : member.dropoff,
        done: !!doneAt.get(stopKey(stop.rideId, stop.type)),
        isCurrentUser: member.userId === viewerId,
      };
    });

    return {
      poolId: pool.id,
      poolStatus: pool.status,
      stops,
      nextStopOrder: stops.find((stop) => !stop.done)?.order ?? null,
      totals: opts.withTotals ? await this.totalsAlong(pool, members, order) : null,
    };
  }

  /**
   * Road distance and time for the whole trip, along the pool's stored stop
   * order (or the default order when none fits), from OSRM. Null when OSRM
   * can't answer: callers keep the fare they have rather than guess.
   */
  async routeTotals(poolId: string): Promise<RouteTotals | null> {
    try {
      const trip = await this.loadTrip(poolId);
      if (!trip || trip.members.length === 0) return null;
      return await this.totalsAlong(trip.pool, trip.members, this.orderFor(parseStoredStops(trip.pool.stop_order), trip.members));
    } catch (error) {
      logger.warn(`[SmartRoute] No road totals for pool ${poolId}: ${(error as Error).message}`);
      return null;
    }
  }

  /** The pool and its active members, in join order. */
  private async loadTrip(poolId: string): Promise<{ pool: TripPool; members: TripMember[] } | null> {
    const { data, error } = await supabaseAdmin.from('pools').select(TRIP_SELECT).eq('id', poolId).maybeSingle();
    if (error) throw error;
    if (!data) return null;

    const members = byJoinTime(
      ((data.pool_members ?? []) as any[])
        .filter((member) => !member.left_at && member.rides)
        .map((member): TripMember => ({
          rideId: member.ride_id,
          userId: member.user_id,
          joinedAt: member.joined_at,
          pickup: { latitude: member.rides.pickup_lat, longitude: member.rides.pickup_lng },
          dropoff: { latitude: member.rides.dropoff_lat, longitude: member.rides.dropoff_lng },
          pickupAddress: member.rides.pickup_address ?? null,
          dropoffAddress: member.rides.dropoff_address ?? null,
        }))
    );
    return { pool: data as TripPool, members };
  }

  /** The stored order when it lists exactly these members' stops, else the default one. */
  private orderFor(stored: StoredStop[] | null, members: TripMember[]): Stop[] {
    const stops = stored?.map((stop): Stop => ({ rideId: stop.ride_id, type: stop.type }));
    return stops && isValidStopOrder(stops, members.map((member) => member.rideId)) ? stops : defaultStopOrder(members);
  }

  private async totalsAlong(pool: TripPool, members: TripMember[], order: Stop[]): Promise<RouteTotals | null> {
    try {
      const { points, riders } = tableLayout(members);
      const evaluation = evaluateOrder(order, riders, await osrmService.getTable(points, pool.vehicle_type));
      if (!evaluation) return null;
      return toRouteTotals({ distanceMeters: evaluation.totalDistanceMeters, durationSeconds: evaluation.totalDurationSeconds });
    } catch (error) {
      logger.warn(`[SmartRoute] No road totals for pool ${pool.id}: ${(error as Error).message}`);
      return null;
    }
  }
}

export const smartRouteService = new SmartRouteService();
