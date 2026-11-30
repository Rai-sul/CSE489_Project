/**
 * The insertion engine: which stop order should a pool drive, and does every
 * rider stay within the rules? Pure functions only - no I/O.
 *
 * Input is a directed OSRM table, so A→B is never assumed to equal B→A. A
 * pool holds at most 3 riders, which gives at most 90 valid orders (6 for a
 * CNG), so every order is tried: no heuristics, no pruning.
 *
 * Search, join, advance auto-assign, Priyo Sathi and the stored trip order all
 * go through here, so matching and routing can never disagree.
 */
import { LegTable, MatchResult, RejectionReason, RiderTiming, Stop, StopType, StoredStop, TrafficLeg } from '../types/matching';
import type { Location } from '../types';
import type { DayCode, MatchingConfig, TrafficWindow } from '../config/matching';

/** Placeholder ride id for the rider being matched, before their ride exists. */
export const NEW_RIDER_ID = 'NEW_RIDER';

const MAX_RIDERS = 3;
// Sums of OSRM floats can land a hair past a limit they meet exactly.
const EPSILON = 1e-6;

/** Where a rider's two stops sit in the table. */
export interface RiderPoints {
  rideId: string;
  pickup: number;
  dropoff: number;
}

export interface MatchRules {
  maxExtraSeconds: number;
  maxExtraPercent: number;
  maxAddedDrivingPercent: number;
}

/**
 * screen:     OSRM times, limits loosened by MATCH_OSRM_SCREEN_FACTOR
 * traffic:    Google traffic times, the office-hours window's limits
 * osrm-final: OSRM times as the final answer, always the base limits
 */
export type RuleMode = 'screen' | 'traffic' | 'osrm-final';

export interface ResolvedRules {
  rules: MatchRules;
  /** 'base' or the window's name, with '+screen' for the screen */
  ruleSet: string;
}

export interface OrderEvaluation {
  stops: Stop[];
  legDurations: number[];
  legDistances: number[];
  totalDurationSeconds: number;
  totalDistanceMeters: number;
  riders: RiderTiming[];
}

export interface EngineResult {
  valid: boolean;
  rejectionReason?: RejectionReason;
  best: OrderEvaluation | null;
  addedDrivingMeters: number;
  baselineDistanceMeters: number;
}

/** Every order in which each rider is picked up before being dropped off. */
export function enumerateOrders(rideIds: string[]): Stop[][] {
  if (rideIds.length > MAX_RIDERS) {
    throw new Error(`A pool holds at most ${MAX_RIDERS} riders; got ${rideIds.length}`);
  }
  if (new Set(rideIds).size !== rideIds.length) {
    throw new Error('Each rider may appear only once');
  }

  const orders: Stop[][] = [];
  const picked = new Set<string>();
  const dropped = new Set<string>();
  const current: Stop[] = [];

  const visit = () => {
    if (current.length === rideIds.length * 2) {
      orders.push([...current]);
      return;
    }
    for (const rideId of rideIds) {
      if (!picked.has(rideId)) {
        picked.add(rideId);
        current.push({ rideId, type: 'PICKUP' });
        visit();
        current.pop();
        picked.delete(rideId);
      } else if (!dropped.has(rideId)) {
        dropped.add(rideId);
        current.push({ rideId, type: 'DROPOFF' });
        visit();
        current.pop();
        dropped.delete(rideId);
      }
    }
  };

  visit();
  return orders;
}

const cell = (matrix: (number | null)[][], from: number, to: number): number | null => {
  const value = matrix[from]?.[to];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

const positionOf = (stops: Stop[], rideId: string, type: StopType): number =>
  stops.findIndex((stop) => stop.rideId === rideId && stop.type === type);

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

/** Times one order on the table; null when any leg or solo trip has no road route. */
export function evaluateOrder(stops: Stop[], riders: RiderPoints[], table: LegTable): OrderEvaluation | null {
  const byId = new Map(riders.map((rider) => [rider.rideId, rider]));
  const points = stops.map((stop) => {
    const rider = byId.get(stop.rideId);
    if (!rider) throw new Error(`Stop for unknown ride ${stop.rideId}`);
    return stop.type === 'PICKUP' ? rider.pickup : rider.dropoff;
  });

  const legDurations: number[] = [];
  const legDistances: number[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const duration = cell(table.durations, points[i], points[i + 1]);
    const distance = cell(table.distances, points[i], points[i + 1]);
    if (duration === null || distance === null) return null;
    legDurations.push(duration);
    legDistances.push(distance);
  }

  const timings: RiderTiming[] = [];
  for (const rider of riders) {
    const solo = cell(table.durations, rider.pickup, rider.dropoff);
    if (solo === null) return null;
    const pooled = sum(legDurations.slice(positionOf(stops, rider.rideId, 'PICKUP'), positionOf(stops, rider.rideId, 'DROPOFF')));
    timings.push({
      rideId: rider.rideId,
      soloDurationSeconds: solo,
      pooledDurationSeconds: pooled,
      extraSeconds: Math.max(0, pooled - solo),
    });
  }

  return {
    stops,
    legDurations,
    legDistances,
    totalDurationSeconds: sum(legDurations),
    totalDistanceMeters: sum(legDistances),
    riders: timings,
  };
}

/** A rider may lose at most min(minutes cap, percent of their solo time). */
export function passesDelayRule(timing: RiderTiming, rules: MatchRules): boolean {
  const percentCap = (rules.maxExtraPercent * timing.soloDurationSeconds) / 100;
  return timing.extraSeconds <= Math.min(rules.maxExtraSeconds, percentCap) + EPSILON;
}

const orderKey = (stops: Stop[]): string => stops.map((stop) => `${stop.rideId}:${stop.type}`).join(',');

// Fastest, then shortest, then a fixed tie-break so repeated runs agree.
function isBetter(candidate: OrderEvaluation, current: OrderEvaluation | null): boolean {
  if (!current) return true;
  if (candidate.totalDurationSeconds !== current.totalDurationSeconds) {
    return candidate.totalDurationSeconds < current.totalDurationSeconds;
  }
  if (candidate.totalDistanceMeters !== current.totalDistanceMeters) {
    return candidate.totalDistanceMeters < current.totalDistanceMeters;
  }
  return orderKey(candidate.stops) < orderKey(current.stops);
}

/**
 * The best order for the pool plus the new rider: the fastest one in which
 * every rider passes the delay rule and the new rider adds no more than the
 * allowed driving. Added driving is measured against the existing riders'
 * own fastest order, with no limits applied to that baseline.
 */
export function findBestOrder(existing: RiderPoints[], newRider: RiderPoints, table: LegTable, rules: MatchRules): EngineResult {
  const rejected = (reason: RejectionReason, added = 0, baseline = 0): EngineResult => ({
    valid: false,
    rejectionReason: reason,
    best: null,
    addedDrivingMeters: added,
    baselineDistanceMeters: baseline,
  });

  let baseline: OrderEvaluation | null = null;
  if (existing.length > 0) {
    for (const order of enumerateOrders(existing.map((rider) => rider.rideId))) {
      const evaluation = evaluateOrder(order, existing, table);
      if (evaluation && isBetter(evaluation, baseline)) baseline = evaluation;
    }
    if (!baseline) return rejected('NO_ROAD_ROUTE');
  }
  const baselineDistance = baseline?.totalDistanceMeters ?? 0;

  const newSoloDistance = cell(table.distances, newRider.pickup, newRider.dropoff);
  if (newSoloDistance === null) return rejected('NO_ROAD_ROUTE', 0, baselineDistance);
  const allowedAdded = (rules.maxAddedDrivingPercent * newSoloDistance) / 100;

  const riders = [...existing, newRider];
  let best: OrderEvaluation | null = null;
  let fastest: { evaluation: OrderEvaluation; delayOk: boolean } | null = null;

  for (const order of enumerateOrders(riders.map((rider) => rider.rideId))) {
    const evaluation = evaluateOrder(order, riders, table);
    if (!evaluation) continue;

    const delayOk = evaluation.riders.every((timing) => passesDelayRule(timing, rules));
    const addedOk = evaluation.totalDistanceMeters - baselineDistance <= allowedAdded + EPSILON;

    if (!fastest || isBetter(evaluation, fastest.evaluation)) fastest = { evaluation, delayOk };
    if (delayOk && addedOk && isBetter(evaluation, best)) best = evaluation;
  }

  if (!fastest) return rejected('NO_ROAD_ROUTE', 0, baselineDistance);

  if (!best) {
    // Explain the refusal with the order a driver would naturally take. An
    // order that serves riders one after another always has zero delay, so
    // "no order passes the delay rule" would almost never be the answer.
    return rejected(
      fastest.delayOk ? 'EXCESSIVE_ADDITIONAL_DRIVING' : 'EXCESSIVE_RIDER_DELAY',
      fastest.evaluation.totalDistanceMeters - baselineDistance,
      baselineDistance
    );
  }

  return {
    valid: true,
    best,
    addedDrivingMeters: best.totalDistanceMeters - baselineDistance,
    baselineDistanceMeters: baselineDistance,
  };
}

/**
 * Re-checks a frozen order with Google traffic legs. One ordered route gives
 * no solo traffic times, so each rider's solo time is scaled by how much
 * slower this order is in traffic than on OSRM.
 */
export function applyTraffic(
  evaluation: OrderEvaluation,
  googleLegs: TrafficLeg[],
  rules: MatchRules
): { valid: boolean; riders: RiderTiming[]; totalDurationSeconds: number } {
  if (googleLegs.length !== evaluation.legDurations.length) {
    throw new Error(`Expected ${evaluation.legDurations.length} traffic legs, got ${googleLegs.length}`);
  }

  const legSeconds = googleLegs.map((leg) => leg.durationSeconds);
  const osrmTotal = sum(evaluation.legDurations);
  const googleTotal = sum(legSeconds);
  const ratio = osrmTotal > 0 ? googleTotal / osrmTotal : 1;

  const riders = evaluation.riders.map((timing) => {
    const pooled = sum(legSeconds.slice(
      positionOf(evaluation.stops, timing.rideId, 'PICKUP'),
      positionOf(evaluation.stops, timing.rideId, 'DROPOFF')
    ));
    const solo = timing.soloDurationSeconds * ratio;
    return {
      rideId: timing.rideId,
      soloDurationSeconds: solo,
      pooledDurationSeconds: pooled,
      extraSeconds: Math.max(0, pooled - solo),
    };
  });

  return {
    valid: riders.every((timing) => passesDelayRule(timing, rules)),
    riders,
    totalDurationSeconds: googleTotal,
  };
}

// Office hours are Dhaka hours. The host may run on UTC, so never read the
// server clock's local time.
const dhakaClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Dhaka',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function dhakaDayAndTime(now: Date): { day: DayCode; time: string } {
  const parts = dhakaClock.formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    day: part('weekday').slice(0, 3).toUpperCase() as DayCode,
    time: `${part('hour').padStart(2, '0')}:${part('minute').padStart(2, '0')}`,
  };
}

/** The first window that covers this moment in Dhaka time, if any. */
export function activeWindow(windows: TrafficWindow[], now: Date): TrafficWindow | null {
  if (windows.length === 0) return null;
  const { day, time } = dhakaDayAndTime(now);
  return windows.find((window) => window.days.includes(day) && time >= window.from && time < window.to) ?? null;
}

export function resolveRules(cfg: MatchingConfig, now: Date, mode: RuleMode): ResolvedRules {
  const base: MatchRules = {
    maxExtraSeconds: cfg.maxExtraMinutes * 60,
    maxExtraPercent: cfg.maxExtraPercent,
    maxAddedDrivingPercent: cfg.maxAddedDrivingPercent,
  };
  // Free-flow OSRM times don't grow at rush hour, so a final OSRM answer
  // always uses the base limits.
  if (mode === 'osrm-final') return { rules: base, ruleSet: 'base' };

  const window = activeWindow(cfg.trafficWindows, now);
  const timed: MatchRules = {
    ...base,
    maxExtraSeconds: (window?.maxExtraMinutes ?? cfg.maxExtraMinutes) * 60,
    maxExtraPercent: window?.maxExtraPercent ?? cfg.maxExtraPercent,
  };
  const name = window?.name ?? 'base';
  if (mode === 'traffic') return { rules: timed, ruleSet: name };

  // The screen must never be stricter than the traffic check it feeds.
  // Added driving is decided on OSRM alone, so it is never loosened.
  return {
    rules: {
      ...timed,
      maxExtraSeconds: timed.maxExtraSeconds * cfg.osrmScreenFactor,
      maxExtraPercent: timed.maxExtraPercent * cfg.osrmScreenFactor,
    },
    ruleSet: `${name}+screen`,
  };
}

/** Ranking of valid matches: least added driving first, then the gentlest, fastest, then pool id. */
export function compareMatches(a: MatchResult, b: MatchResult, newRiderId: string = NEW_RIDER_ID): number {
  if (a.addedDrivingMeters !== b.addedDrivingMeters) return a.addedDrivingMeters - b.addedDrivingMeters;

  const worstDelay = (result: MatchResult) => Math.max(0, ...result.riders.map((rider) => rider.extraSeconds));
  const delayA = worstDelay(a);
  const delayB = worstDelay(b);
  if (delayA !== delayB) return delayA - delayB;

  const pooledTime = (result: MatchResult) =>
    result.riders.find((rider) => rider.rideId === newRiderId)?.pooledDurationSeconds ?? Number.MAX_VALUE;
  const pooledA = pooledTime(a);
  const pooledB = pooledTime(b);
  if (pooledA !== pooledB) return pooledA - pooledB;

  return a.poolId < b.poolId ? -1 : a.poolId > b.poolId ? 1 : 0;
}

/** Exactly these rides, each picked up once and dropped off once, after its pickup. */
export function isValidStopOrder(stops: Stop[], rideIds: string[]): boolean {
  const wanted = new Set(rideIds);
  if (wanted.size !== rideIds.length || stops.length !== rideIds.length * 2) return false;

  const picked = new Set<string>();
  const dropped = new Set<string>();
  for (const stop of stops) {
    if (!wanted.has(stop.rideId)) return false;
    if (stop.type === 'PICKUP') {
      if (picked.has(stop.rideId)) return false;
      picked.add(stop.rideId);
    } else if (stop.type === 'DROPOFF') {
      if (!picked.has(stop.rideId) || dropped.has(stop.rideId)) return false;
      dropped.add(stop.rideId);
    } else {
      return false;
    }
  }
  return picked.size === wanted.size && dropped.size === wanted.size;
}

/** Members in the order they joined; ties by ride id so every caller agrees. */
export function byJoinTime<T extends { rideId: string; joinedAt: string }>(members: T[]): T[] {
  return [...members].sort((a, b) =>
    a.joinedAt === b.joinedAt ? (a.rideId < b.rideId ? -1 : 1) : Date.parse(a.joinedAt) - Date.parse(b.joinedAt)
  );
}

/**
 * The points of an OSRM table for these riders, in the order given: each
 * rider's pickup, then their drop-off. Matching and the fare both use this
 * layout (members by join time, then the new rider), so a fare worked out
 * right after a join reuses the join's cached table.
 */
export function tableLayout(riders: Array<{ rideId: string; pickup: Location; dropoff: Location }>): {
  points: Location[];
  riders: RiderPoints[];
} {
  const points: Location[] = [];
  const laidOut = riders.map((rider): RiderPoints => {
    points.push(rider.pickup, rider.dropoff);
    return { rideId: rider.rideId, pickup: points.length - 2, dropoff: points.length - 1 };
  });
  return { points, riders: laidOut };
}

/** The order for pools that have none stored: every pickup by join time, then every drop-off. */
export function defaultStopOrder(members: Array<{ rideId: string; joinedAt: string }>): Stop[] {
  const sorted = byJoinTime(members);
  return [
    ...sorted.map((member): Stop => ({ rideId: member.rideId, type: 'PICKUP' })),
    ...sorted.map((member): Stop => ({ rideId: member.rideId, type: 'DROPOFF' })),
  ];
}

/** The database form of an order; idMap swaps a placeholder id for the real ride id. */
export function toStoredStops(stops: Stop[], idMap: Record<string, string> = {}): StoredStop[] {
  return stops.map((stop) => ({ ride_id: idMap[stop.rideId] ?? stop.rideId, type: stop.type }));
}

/** Reads pools.stop_order; null when it is missing or not a list of stops. */
export function parseStoredStops(value: unknown): StoredStop[] | null {
  if (!Array.isArray(value)) return null;

  const stops: StoredStop[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return null;
    const { ride_id, type, done_at } = item as Record<string, unknown>;
    if (typeof ride_id !== 'string' || (type !== 'PICKUP' && type !== 'DROPOFF')) return null;
    if (done_at !== undefined && done_at !== null && typeof done_at !== 'string') return null;
    stops.push(typeof done_at === 'string' ? { ride_id, type, done_at } : { ride_id, type });
  }
  return stops;
}
