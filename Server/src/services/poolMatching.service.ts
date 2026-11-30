/**
 * Pool matching: which open pools can take this rider, and in which stop order.
 *
 * Search runs:
 *   1. basic filters (database, then seats, liveness, gender, membership)
 *   2. H3 corridor shortlist
 *   3. one OSRM table per candidate, screened by the insertion engine with
 *      loosened time limits
 *   4. rank
 *   5. the final check for the best few
 *   6. rank again
 *
 * H3 only picks candidates; the engine (utils/stopOrder.ts) decides every
 * match, on directed OSRM road times. Join, preview, advance auto-assign and
 * Priyo Sathi all use matchPool, so they can never disagree with search.
 */
import {
  AlternativeSuggestion,
  GenderPreference,
  LegTable,
  Location,
  MatchResult,
  Pool,
  PoolSearchAnalytics,
  PoolSearchMetadata,
  PoolStatus,
  RejectionReason,
  Ride,
  TrafficLeg,
  VehicleType,
} from '../types';
import { h3Utils } from '../utils/h3.utils';
import { CONSTANTS } from '../config/constants';
import { supabaseAdmin } from '../config/supabase';
import { SEARCH_TIMING } from './lookupTime.service';
import { config } from '../config/env';
import { poolSearchResponseService } from './poolSearchResponse.service';
import { osrmService, OsrmNoSegmentError, OsrmUnavailableError } from './osrm.service';
import { googleMapsService } from './googleMaps.service';
import { unifiedCacheService } from './unifiedCache.service';
import {
  applyTraffic,
  byJoinTime,
  compareMatches,
  findBestOrder,
  NEW_RIDER_ID,
  OrderEvaluation,
  ResolvedRules,
  resolveRules,
  RiderPoints,
  tableLayout,
} from '../utils/stopOrder';
import { logger } from '../utils/logger';

// ============================================
// TYPES
// ============================================

export interface MatchMember {
  rideId: string;
  userId: string;
  joinedAt: string;
  pickup: Location;
  dropoff: Location;
  pickupAddress?: string | null;
  dropoffAddress?: string | null;
}

/** A pool and its active members' trips: everything the engine needs. */
export interface MatchCandidate {
  pool: Pool;
  members: MatchMember[];
}

/** The rider being matched; rideId is NEW_RIDER_ID until their ride exists. */
export interface RiderTrip {
  rideId: string;
  pickup: Location;
  dropoff: Location;
}

/**
 * off:        OSRM times with the base limits (advance auto-assign, Priyo Sathi invites)
 * reuse-only: a traffic result cached by an earlier search, never a new Google call (preview)
 * fetch:      may ask Google for traffic times (join)
 */
export type GoogleMode = 'off' | 'reuse-only' | 'fetch';

/** Google traffic-check counts, for the search and join log lines. */
export interface GoogleCheckStats {
  requests: number;
  latencyMs: number;
  failures: number;
  rejections: number;
}

export interface PoolMatchOutcome {
  result: MatchResult;
  /** The limits that decided: 'base' or an office-hours window's name */
  ruleSet: string;
  /** OSRM totals along the chosen order, for the fare */
  osrmTotals: { distanceMeters: number; durationSeconds: number } | null;
  osrmLegSeconds: number[];
  /** Road metres of each leg along the chosen order */
  osrmLegMeters: number[];
  googleLegSeconds: number[] | null;
}

/** One search result. Only numbers the server worked out, and no other riders' ids. */
export interface PoolMatchSummary {
  poolId: string;
  isAdvance: boolean;
  scheduledPickupAt?: string;
  currentPassengers: number;
  maxPassengers: number;
  seatsLeft: number;
  yourExtraMinutes: number;
  yourTripMinutes: number;
  /** 1-based position of the rider's pickup in the stop order */
  yourPickupStop: number;
  stopCount: number;
  trafficChecked: boolean;
}

export interface PoolSearchInput {
  userId: string;
  pickup: Location;
  dropoff: Location;
  vehicleType: VehicleType;
  /** Already checked against the stored profile */
  genderRestriction: GenderPreference;
}

export interface EnhancedPoolSearchResponse {
  matches: PoolMatchSummary[];
  alternatives: AlternativeSuggestion[];
  analytics: PoolSearchAnalytics;
  metadata: PoolSearchMetadata;
  hasMatches: boolean;
  totalPoolsFound: number;
  /** OSRM could not be reached, so some or all pools went unchecked */
  routingUnavailable: boolean;
}

/** No road a car can stop on is near the rider's pin: they have to move it. */
export class PinNotRoutableError extends Error {
  readonly code = 'PIN_NOT_ROUTABLE';

  constructor(message = 'No road a car can stop on is close enough to this pin') {
    super(message);
    this.name = 'PinNotRoutableError';
  }
}

export class InvalidCoordinatesError extends Error {
  readonly code = 'INVALID_COORDINATES';

  constructor(message = 'Pickup and drop-off need valid coordinates') {
    super(message);
    this.name = 'InvalidCoordinatesError';
  }
}

// ============================================
// INTERNALS
// ============================================

/** A pools row with pool_members and their rides embedded. */
export interface CandidateRow extends Pool {
  pool_members:
    | Array<{
        ride_id: string;
        user_id: string;
        joined_at: string;
        left_at: string | null;
        rides: {
          pickup_lat: number | null;
          pickup_lng: number | null;
          pickup_address: string | null;
          dropoff_lat: number | null;
          dropoff_lng: number | null;
          dropoff_address: string | null;
        } | null;
      }>
    | null;
}

/** Pools with their members' trips embedded: every candidate query selects this. */
export const CANDIDATE_SELECT =
  '*, pool_members(ride_id, user_id, joined_at, left_at, rides(pickup_lat, pickup_lng, pickup_address, dropoff_lat, dropoff_lng, dropoff_address))';

/**
 * Whether the user has a pool_members row in this pool, even one they left.
 * The table keeps one row per rider and pool, so a rider can join a pool only
 * once: a pool they left is never offered to them again.
 */
export const hasJoinedBefore = (row: CandidateRow, userId: string): boolean =>
  (row.pool_members ?? []).some((member) => member.user_id === userId);

// OSRM tables requested at once during one search.
const MAX_TABLES_IN_FLIGHT = 4;

// Trip lines and the shortlist ring use H3 resolution 7 (cells about 2 km apart).
const SHORTLIST_RESOLUTION = 7;

const REJECTION_REASONS: RejectionReason[] = [
  'POOL_STATE_INVALID',
  'SEAT_UNAVAILABLE',
  'NO_ROAD_ROUTE',
  'INVALID_STOP_ORDER',
  'EXCESSIVE_RIDER_DELAY',
  'EXCESSIVE_ADDITIONAL_DRIVING',
  'ROUTING_UNAVAILABLE',
];

/** A pool's stops plus the rider's, on one OSRM table, laid out for the engine. */
interface RoadCheck {
  candidate: MatchCandidate;
  rider: RiderTrip;
  table: LegTable;
  existing: RiderPoints[];
  newRider: RiderPoints;
}

type RoadResult = { ok: true; check: RoadCheck } | { ok: false; reason: RejectionReason };

/** The engine's answer on one set of limits, with the order it chose. */
interface Decision {
  outcome: PoolMatchOutcome;
  best: OrderEvaluation | null;
}

// A traffic result holds for the same pool, members and rider's trip, so the
// join can reuse the one its search just paid for.
function googleCacheKey({ candidate, rider }: RoadCheck): string {
  const rideIds = candidate.members.map((member) => member.rideId).sort().join(',');
  const place = (point: Location) => `${point.latitude.toFixed(5)},${point.longitude.toFixed(5)}`;
  return `match:google:v1:${candidate.pool.id}:${rideIds}:${place(rider.pickup)}:${place(rider.dropoff)}`;
}

const orderKey = (evaluation: OrderEvaluation): string =>
  evaluation.stops.map((stop) => `${stop.rideId}:${stop.type}`).join(',');

const isValidLocation = (point: Location): boolean =>
  Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
  && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180;

// A missing coordinate stays NaN; 0 would be a real place.
const toLocation = (latitude: unknown, longitude: unknown): Location => ({
  latitude: typeof latitude === 'number' ? latitude : Number.NaN,
  longitude: typeof longitude === 'number' ? longitude : Number.NaN,
});

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Grid steps from a cell to the nearest cell of a trip line; Infinity when H3 can't tell. */
function stepsToLine(cell: string, line: Set<string>): number {
  let best = Infinity;
  for (const lineCell of line) {
    const steps = h3Utils.getH3Distance(cell, lineCell);
    if (steps >= 0 && steps < best) best = steps;
  }
  return best;
}

function rejectedOutcome(poolId: string, reason: RejectionReason, ruleSet: string): PoolMatchOutcome {
  return {
    result: {
      poolId,
      valid: false,
      rejectionReason: reason,
      stopOrder: [],
      totalDistanceMeters: 0,
      totalDurationSeconds: 0,
      riders: [],
      addedDrivingMeters: 0,
      trafficChecked: false,
    },
    ruleSet,
    osrmTotals: null,
    osrmLegSeconds: [],
    osrmLegMeters: [],
    googleLegSeconds: null,
  };
}

/** Runs fn over the items, at most `limit` at a time. */
async function runLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// ============================================
// POOL MATCHING SERVICE
// ============================================

export class PoolMatchingService {
  // Pool states an instant rider can be shown. SCHEDULED is included so that
  // advance pools can appear in the same list, but only while
  // isAdvancePoolJoinableNow allows it.
  private readonly DISCOVERABLE_STATUSES: PoolStatus[] = ['SCHEDULED', 'WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER'];

  /**
   * Whether an advance pool is inside its Active Pickup Range.
   *
   * The range opens the moment the pool reaches two confirmed riders - merely
   * joining is not enough - and closes at the scheduled pickup time. Instant
   * pools are unaffected and always pass.
   *
   * Always evaluated against server time. The same conditions are re-checked
   * under a row lock in atomic_join_pool, so a stale discovery result cannot
   * be replayed into a join.
   */
  isAdvancePoolJoinableNow(
    pool: Pick<Pool, 'is_advance' | 'active_range_start_at' | 'scheduled_pickup_at'>,
    now: Date = new Date()
  ): boolean {
    if (!pool.is_advance) {
      return true;
    }

    if (!pool.active_range_start_at || !pool.scheduled_pickup_at) {
      return false;
    }

    const nowMs = now.getTime();
    return (
      nowMs >= new Date(pool.active_range_start_at).getTime() &&
      nowMs < new Date(pool.scheduled_pickup_at).getTime()
    );
  }

  /**
   * Whether an instant pool still gathering riders is inside its lookup
   * window. Only that state can go stale: a pool waiting for its driver stays
   * joinable, and advance pools use their Active Pickup Range instead.
   */
  isWithinSearchWindow(pool: Pick<Pool, 'is_advance' | 'status' | 'created_at'>, now: Date = new Date()): boolean {
    if (pool.is_advance || pool.status !== 'WAITING_FOR_RIDERS') {
      return true;
    }
    return now.getTime() - new Date(pool.created_at).getTime() < SEARCH_TIMING.TOTAL_SECONDS * 1000;
  }

  /** A pool can be shown: an instant one inside its window, an advance one inside its range. */
  private isLive(pool: Pool, now: Date): boolean {
    return pool.is_advance ? this.isAdvancePoolJoinableNow(pool, now) : this.isWithinSearchWindow(pool, now);
  }

  /** FEMALE_ONLY both ways: such a pool takes only such riders, and such a rider sees only such pools. */
  private isGenderCompatible(pool: Pool, rider: GenderPreference): boolean {
    return (pool.gender_restriction === 'FEMALE_ONLY') === (rider === 'FEMALE_ONLY');
  }

  /** Seats a pool can still give. Capacity comes from the vehicle type, never the row. */
  seatsLeft(candidate: MatchCandidate): number {
    const capacity = CONSTANTS.VEHICLE_CAPACITY[candidate.pool.vehicle_type] ?? 0;
    return capacity - Math.max(candidate.pool.current_passengers, candidate.members.length);
  }

  /** Pools that can show up in a search, with their members' trips. */
  async searchPools(input: PoolSearchInput): Promise<EnhancedPoolSearchResponse> {
    if (!isValidLocation(input.pickup) || !isValidLocation(input.dropoff)) {
      throw new InvalidCoordinatesError();
    }

    const startedAt = Date.now();
    const now = new Date();
    const reasons = Object.fromEntries(REJECTION_REASONS.map((reason) => [reason, 0])) as Record<RejectionReason, number>;

    // 1. Basic filters. The database drops what it can; the rest needs the
    //    row or its members.
    const rows = await this.queryOpenPools(input);
    const open: MatchCandidate[] = [];
    for (const row of rows) {
      const candidate = this.toCandidate(row);
      if (this.seatsLeft(candidate) <= 0) {
        reasons.SEAT_UNAVAILABLE += 1;
      } else if (!this.isLive(candidate.pool, now)) {
        reasons.POOL_STATE_INVALID += 1;
      } else if (this.isGenderCompatible(candidate.pool, input.genderRestriction) && !hasJoinedBefore(row, input.userId)) {
        open.push(candidate);
      }
    }

    // 2. Shortlist.
    const shortlisted = this.shortlist(open, input.pickup, input.dropoff);

    // 3. OSRM screen. Its looser time limits leave the final say to the final
    //    check; added driving is never loosened.
    const rider: RiderTrip = { rideId: NEW_RIDER_ID, pickup: input.pickup, dropoff: input.dropoff };
    const screenRules = resolveRules(config.matching, now, 'screen');
    const finalRules = resolveRules(config.matching, now, 'osrm-final');
    const state = { routingUnavailable: false, pinError: null as PinNotRoutableError | null };
    const screened: Array<{ check: RoadCheck } & Decision> = [];
    let osrmRejections = 0;
    let insertionMs = 0;

    const decideTimed = (check: RoadCheck, rules: ResolvedRules): Decision => {
      const engineStartedAt = performance.now();
      const decision = this.decide(check, rules);
      insertionMs += performance.now() - engineStartedAt;
      return decision;
    };

    const osrmStartedAt = Date.now();
    await runLimited(shortlisted, MAX_TABLES_IN_FLIGHT, async (candidate) => {
      // Once OSRM is down or the rider's pin is off-road, more requests can't help.
      if (state.pinError) return;
      if (state.routingUnavailable) {
        reasons.ROUTING_UNAVAILABLE += 1;
        return;
      }

      let road: RoadResult;
      try {
        road = await this.roadCheck(candidate, rider);
      } catch (error) {
        if (error instanceof PinNotRoutableError) {
          state.pinError = error;
          return;
        }
        if (error instanceof OsrmUnavailableError) {
          state.routingUnavailable = true;
          reasons.ROUTING_UNAVAILABLE += 1;
          return;
        }
        throw error;
      }

      if (!road.ok) {
        osrmRejections += 1;
        reasons[road.reason] += 1;
        return;
      }
      const { outcome, best } = decideTimed(road.check, screenRules);
      if (outcome.result.valid) {
        screened.push({ check: road.check, outcome, best });
      } else {
        osrmRejections += 1;
        reasons[outcome.result.rejectionReason!] += 1;
      }
    });
    if (state.pinError) throw state.pinError;
    const osrmLatencyMs = Date.now() - osrmStartedAt;

    // 4. Rank, 5. the final check for the best few (in parallel), 6. rank again.
    // Google is the costly step, so only the best few go to it. Without it the
    // final check runs on tables already fetched, so every screened pool gets
    // it: a valid pool is never hidden behind finalists that fail.
    screened.sort((a, b) => compareMatches(a.outcome.result, b.outcome.result));
    const googleInPlay = config.matching.trafficCheck && googleMapsService.isTrafficCheckAvailable();
    const google: GoogleCheckStats = { requests: 0, latencyMs: 0, failures: 0, rejections: 0 };
    const finalists = await Promise.all(
      (googleInPlay ? screened.slice(0, config.matching.googleFinalists) : screened).map(async (entry) => ({
        candidate: entry.check.candidate,
        outcome: await this.finalize(entry.check, entry, now, 'fetch', google),
      }))
    );
    const accepted = finalists.filter(({ outcome }) => outcome.result.valid);
    for (const { outcome } of finalists) {
      if (!outcome.result.valid) reasons[outcome.result.rejectionReason!] += 1;
    }
    accepted.sort((a, b) => compareMatches(a.outcome.result, b.outcome.result));
    const matches = accepted
      .slice(0, config.matching.googleFinalists)
      .map(({ candidate, outcome }) => this.summarize(candidate, outcome, rider.rideId));

    // What the app shows when nothing matched.
    const rideLike = {
      dropoff_lat: input.dropoff.latitude,
      dropoff_lng: input.dropoff.longitude,
      vehicle_type: input.vehicleType,
      gender_restriction: input.genderRestriction,
    } as Ride;
    const nearbyPools = matches.length === 0 ? await poolSearchResponseService.findNearbyIncompatiblePools(rideLike, 5) : [];
    const analytics = poolSearchResponseService.generateAnalytics(open.length, reasons, config.matching.shortlistRing);
    const metadata = await poolSearchResponseService.buildSearchMetadata(rideLike, nearbyPools);
    const alternatives = matches.length === 0
      ? await poolSearchResponseService.generateAlternatives(rideLike, analytics, metadata)
      : [];

    // No coordinates or ids: this line is for tuning the rules and radii.
    logger.info('[Match] search', {
      basic_filter_rejections: rows.length - open.length,
      h3_candidate_count: shortlisted.length,
      osrm_latency_ms: osrmLatencyMs,
      osrm_rejections: osrmRejections,
      insertion_ms: Math.round(insertionMs),
      google_requests: google.requests,
      google_latency_ms: google.latencyMs,
      google_failures: google.failures,
      google_rejections: google.rejections,
      valid_pool_count: matches.length,
      final_join_conflicts: 0,
      rejection_reason_counts: reasons,
      rule_set: finalists.find(({ outcome }) => outcome.result.trafficChecked)?.outcome.ruleSet ?? finalRules.ruleSet,
      routing_unavailable: state.routingUnavailable,
      finalists: finalists.map(({ outcome }) => ({
        osrm_leg_seconds: outcome.osrmLegSeconds,
        google_leg_seconds: outcome.googleLegSeconds,
      })),
      duration_ms: Date.now() - startedAt,
    });

    return {
      matches,
      alternatives,
      analytics,
      metadata,
      hasMatches: matches.length > 0,
      totalPoolsFound: matches.length,
      routingUnavailable: state.routingUnavailable,
    };
  }

  /** The pool and its active members' trips, or null when there is no such pool. */
  async loadCandidate(poolId: string): Promise<MatchCandidate | null> {
    const { data, error } = await supabaseAdmin
      .from('pools')
      .select(CANDIDATE_SELECT)
      .eq('id', poolId)
      .is('deleted_at', null)
      .maybeSingle();

    if (error) throw error;
    return data ? this.toCandidate(data as CandidateRow) : null;
  }

  /**
   * Pools worth an OSRM request, closest first, at most MATCH_OSRM_CANDIDATES.
   *
   * A pool qualifies when the rider's pickup and drop-off each lie within
   * MATCH_SHORTLIST_RING res-7 cells of an active member's trip line: the H3
   * path from that member's pickup cell to their drop-off cell. So a rider
   * joining mid-route is found, not only one starting near the creator.
   */
  shortlist(candidates: MatchCandidate[], pickup: Location, dropoff: Location): MatchCandidate[] {
    if (!isValidLocation(pickup) || !isValidLocation(dropoff)) {
      throw new InvalidCoordinatesError();
    }

    const { shortlistRing, osrmCandidates } = config.matching;
    const pickupCell = h3Utils.latLngToH3(pickup, SHORTLIST_RESOLUTION);
    const dropoffCell = h3Utils.latLngToH3(dropoff, SHORTLIST_RESOLUTION);

    const nearby: Array<{ candidate: MatchCandidate; steps: number }> = [];
    for (const candidate of candidates) {
      const line = new Set<string>();
      for (const member of candidate.members) {
        if (!isValidLocation(member.pickup) || !isValidLocation(member.dropoff)) continue;
        for (const cell of h3Utils.getRouteH3Indices(member.pickup, member.dropoff, SHORTLIST_RESOLUTION)) {
          line.add(cell);
        }
      }

      const toPickup = stepsToLine(pickupCell, line);
      const toDropoff = stepsToLine(dropoffCell, line);
      if (toPickup <= shortlistRing && toDropoff <= shortlistRing) {
        nearby.push({ candidate, steps: toPickup + toDropoff });
      }
    }

    return nearby
      .sort((a, b) => a.steps - b.steps || byId(a.candidate.pool.id, b.candidate.pool.id))
      .slice(0, osrmCandidates)
      .map(({ candidate }) => candidate);
  }

  /**
   * The best stop order for this pool plus the rider, if every rider stays
   * within the limits. Throws OsrmUnavailableError when OSRM is down,
   * PinNotRoutableError when no road is near the rider's pin, and
   * InvalidCoordinatesError for coordinates that aren't a place.
   */
  async matchPool(
    candidate: MatchCandidate,
    rider: RiderTrip,
    opts: { now?: Date; google: GoogleMode; stats?: GoogleCheckStats }
  ): Promise<PoolMatchOutcome> {
    const now = opts.now ?? new Date();
    const finalRules = resolveRules(config.matching, now, 'osrm-final');
    const road = await this.roadCheck(candidate, rider);
    if (!road.ok) return rejectedOutcome(candidate.pool.id, road.reason, finalRules.ruleSet);
    if (opts.google === 'off') return this.decide(road.check, finalRules).outcome;

    const screened = this.decide(road.check, resolveRules(config.matching, now, 'screen'));
    if (!screened.outcome.result.valid) return screened.outcome;
    const stats = opts.stats ?? { requests: 0, latencyMs: 0, failures: 0, rejections: 0 };
    return this.finalize(road.check, screened, now, opts.google, stats);
  }

  /**
   * The final answer for a pool that passed the screen: Google's traffic
   * times on the frozen order, under this moment's limits. Without Google
   * (switched off, backing off, failing, or a preview with nothing cached)
   * the engine runs again on the same OSRM table with the base limits.
   * Distances and added driving always stay on OSRM.
   */
  private async finalize(
    check: RoadCheck,
    screened: Decision,
    now: Date,
    google: GoogleMode,
    stats: GoogleCheckStats
  ): Promise<PoolMatchOutcome> {
    const frozen = screened.best;
    const legs = frozen && google !== 'off' && config.matching.trafficCheck
      ? await this.trafficLegs(check, frozen, google, stats)
      : null;
    if (!frozen || !legs) return this.decide(check, resolveRules(config.matching, now, 'osrm-final')).outcome;

    const traffic = resolveRules(config.matching, now, 'traffic');
    const checked = applyTraffic(frozen, legs, traffic.rules);
    const trafficFields = {
      osrmLegSeconds: frozen.legDurations,
      osrmLegMeters: frozen.legDistances,
      googleLegSeconds: legs.map((leg) => leg.durationSeconds),
    };

    // Google never picks another order: a frozen order too slow in traffic is refused.
    if (!checked.valid) {
      stats.rejections += 1;
      const rejected = rejectedOutcome(check.candidate.pool.id, 'EXCESSIVE_RIDER_DELAY', traffic.ruleSet);
      return { ...rejected, ...trafficFields, result: { ...rejected.result, trafficChecked: true } };
    }

    return {
      ...trafficFields,
      result: {
        ...screened.outcome.result,
        riders: checked.riders,
        totalDurationSeconds: checked.totalDurationSeconds,
        trafficChecked: true,
      },
      ruleSet: traffic.ruleSet,
      osrmTotals: screened.outcome.osrmTotals,
    };
  }

  /** Google's legs for the frozen order: a cached check of the same order, or one new call when allowed. */
  private async trafficLegs(
    check: RoadCheck,
    frozen: OrderEvaluation,
    google: GoogleMode,
    stats: GoogleCheckStats
  ): Promise<TrafficLeg[] | null> {
    // MATCH_GOOGLE_REUSE_SECONDS=0 turns reuse off (a cache TTL of 0 would mean "the default").
    const reuse = config.matching.googleReuseSeconds > 0;
    const key = googleCacheKey(check);
    const cached = reuse ? await unifiedCacheService.get<{ stopKey: string; legs: TrafficLeg[] }>(key) : null;
    if (cached?.stopKey === orderKey(frozen) && cached.legs.length === frozen.legDurations.length) {
      return cached.legs;
    }
    if (google !== 'fetch' || !googleMapsService.isTrafficCheckAvailable()) return null;

    const trips = new Map([...check.candidate.members, check.rider].map((trip) => [trip.rideId, trip]));
    const stops = frozen.stops.map((stop) => {
      const trip = trips.get(stop.rideId)!;
      return stop.type === 'PICKUP' ? trip.pickup : trip.dropoff;
    });

    stats.requests += 1;
    const startedAt = Date.now();
    const legs = await googleMapsService.computeLegDurations(stops);
    stats.latencyMs += Date.now() - startedAt;
    if (!legs) {
      stats.failures += 1;
      return null;
    }
    if (reuse) {
      await unifiedCacheService.set(key, { stopKey: orderKey(frozen), legs }, config.matching.googleReuseSeconds);
    }
    return legs;
  }

  private async queryOpenPools(input: PoolSearchInput): Promise<CandidateRow[]> {
    const { data, error } = await supabaseAdmin
      .from('pools')
      .select(CANDIDATE_SELECT)
      .eq('vehicle_type', input.vehicleType)
      .in('status', this.DISCOVERABLE_STATUSES)
      .is('deleted_at', null)
      .gt('current_passengers', 0)
      .neq('creator_user_id', input.userId)
      // .neq() alone would also drop every pool without a driver.
      .or(`driver_id.is.null,driver_id.neq.${input.userId}`);

    if (error) throw error;
    return (data ?? []) as CandidateRow[];
  }

  /** A row selected with CANDIDATE_SELECT, as the engine takes it. */
  toCandidate(row: CandidateRow): MatchCandidate {
    const { pool_members: memberRows, ...pool } = row;
    const members = (memberRows ?? [])
      .filter((member) => !member.left_at)
      .map((member): MatchMember => ({
        rideId: member.ride_id,
        userId: member.user_id,
        joinedAt: member.joined_at,
        pickup: toLocation(member.rides?.pickup_lat, member.rides?.pickup_lng),
        dropoff: toLocation(member.rides?.dropoff_lat, member.rides?.dropoff_lng),
        pickupAddress: member.rides?.pickup_address ?? null,
        dropoffAddress: member.rides?.dropoff_address ?? null,
      }));
    return { pool: pool as Pool, members: byJoinTime(members) };
  }

  /** One OSRM table: the members' stops in join order, then the rider's. */
  private async roadCheck(candidate: MatchCandidate, rider: RiderTrip): Promise<RoadResult> {
    if (!isValidLocation(rider.pickup) || !isValidLocation(rider.dropoff)) {
      throw new InvalidCoordinatesError();
    }
    // The engine takes at most 3 riders; the vehicle may take fewer.
    if (this.seatsLeft(candidate) <= 0) return { ok: false, reason: 'SEAT_UNAVAILABLE' };

    const members = byJoinTime(candidate.members);
    if (!members.every((member) => isValidLocation(member.pickup) && isValidLocation(member.dropoff))) {
      return { ok: false, reason: 'POOL_STATE_INVALID' };
    }
    const { points, riders } = tableLayout([...members, rider]);
    const existing = riders.slice(0, -1);
    const newRider = riders[riders.length - 1];

    try {
      const table = await osrmService.getTable(points, candidate.pool.vehicle_type);
      return { ok: true, check: { candidate, rider, table, existing, newRider } };
    } catch (error) {
      if (!(error instanceof OsrmNoSegmentError)) throw error;
      // The rider's own pin would fail with every pool.
      if (error.coordinateIndex !== null && error.coordinateIndex >= newRider.pickup) {
        throw new PinNotRoutableError();
      }
      return { ok: false, reason: 'NO_ROAD_ROUTE' };
    }
  }

  /** Runs the engine on a checked table with one set of limits. */
  private decide(check: RoadCheck, resolved: ResolvedRules): Decision {
    const engine = findBestOrder(check.existing, check.newRider, check.table, resolved.rules);
    const best = engine.valid ? engine.best : null;
    const outcome: PoolMatchOutcome = {
      result: {
        poolId: check.candidate.pool.id,
        valid: engine.valid,
        rejectionReason: engine.rejectionReason,
        stopOrder: best?.stops ?? [],
        totalDistanceMeters: best?.totalDistanceMeters ?? 0,
        totalDurationSeconds: best?.totalDurationSeconds ?? 0,
        riders: best?.riders ?? [],
        addedDrivingMeters: engine.addedDrivingMeters,
        trafficChecked: false,
      },
      ruleSet: resolved.ruleSet,
      osrmTotals: best ? { distanceMeters: best.totalDistanceMeters, durationSeconds: best.totalDurationSeconds } : null,
      osrmLegSeconds: best?.legDurations ?? [],
      osrmLegMeters: best?.legDistances ?? [],
      googleLegSeconds: null,
    };
    return { outcome, best };
  }

  private summarize(candidate: MatchCandidate, outcome: PoolMatchOutcome, riderId: string): PoolMatchSummary {
    const { pool } = candidate;
    const { stopOrder, riders, trafficChecked } = outcome.result;
    const you = riders.find((timing) => timing.rideId === riderId);
    return {
      poolId: pool.id,
      isAdvance: !!pool.is_advance,
      scheduledPickupAt: pool.scheduled_pickup_at ?? undefined,
      currentPassengers: pool.current_passengers,
      maxPassengers: CONSTANTS.VEHICLE_CAPACITY[pool.vehicle_type],
      seatsLeft: this.seatsLeft(candidate),
      yourExtraMinutes: Math.round((you?.extraSeconds ?? 0) / 60),
      yourTripMinutes: Math.round((you?.pooledDurationSeconds ?? 0) / 60),
      yourPickupStop: stopOrder.findIndex((stop) => stop.rideId === riderId && stop.type === 'PICKUP') + 1,
      stopCount: stopOrder.length,
      trafficChecked,
    };
  }

}

export const poolMatchingService = new PoolMatchingService();
