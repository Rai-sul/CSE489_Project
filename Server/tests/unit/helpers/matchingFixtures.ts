/**
 * Shared fixtures for the pool-matching tests: real Dhaka points, pool rows
 * as the candidate query returns them, and hand-built OSRM tables whose
 * answers are worked out in the comments.
 */
import type { MatchCandidate } from '../../../src/services/poolMatching.service';
import type { LegTable, Location, Pool } from '../../../src/types';

// Friday noon in Dhaka: outside every office-hours window, so the base limits
// apply (7 min / 25 %; the screen allows 10.5 min / 37.5 %).
export const NOW = new Date('2026-09-25T06:00:00.000Z');
export const secondsAgo = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();

export const PLACES = {
  mirpur10: { latitude: 23.806914, longitude: 90.368567 },
  motijheel: { latitude: 23.733, longitude: 90.4172 },
  farmgate: { latitude: 23.757502, longitude: 90.389992 },
  banani: { latitude: 23.793563, longitude: 90.404011 },
  shahbag: { latitude: 23.7389, longitude: 90.3958 },
  gabtoli: { latitude: 23.7833, longitude: 90.3444 },
  dhanmondi: { latitude: 23.7461, longitude: 90.3742 },
  uttara3: { latitude: 23.8636, longitude: 90.3984 },
  uttara13: { latitude: 23.874, longitude: 90.386 },
} satisfies Record<string, Location>;

export const isAt = (point: Location, place: Location) =>
  point.latitude === place.latitude && point.longitude === place.longitude;

export interface MemberSpec {
  rideId: string;
  userId: string;
  from: Location;
  to: Location;
  joinedAt?: string;
  leftAt?: string | null;
  pickupAddress?: string | null;
  dropoffAddress?: string | null;
}

export const member = (
  rideId: string,
  userId: string,
  from: Location = PLACES.mirpur10,
  to: Location = PLACES.motijheel
): MemberSpec => ({ rideId, userId, from, to });

/** A pools row with pool_members and their rides embedded, as the candidate query returns it. */
export function poolRow(id: string, members: MemberSpec[], overrides: Record<string, unknown> = {}) {
  return {
    id,
    creator_user_id: members[0]?.userId ?? 'creator',
    driver_id: null,
    status: 'WAITING_FOR_RIDERS',
    vehicle_type: 'CAR',
    gender_restriction: 'ANY',
    current_passengers: members.filter((m) => !m.leftAt).length,
    max_passengers: 3,
    is_advance: false,
    scheduled_pickup_at: null,
    active_range_start_at: null,
    stop_order: null,
    fare_per_person: null,
    created_at: secondsAgo(10),
    deleted_at: null,
    ...overrides,
    pool_members: members.map((m, i) => ({
      ride_id: m.rideId,
      user_id: m.userId,
      joined_at: m.joinedAt ?? secondsAgo(10 - i),
      left_at: m.leftAt ?? null,
      rides: {
        pickup_lat: m.from.latitude,
        pickup_lng: m.from.longitude,
        pickup_address: m.pickupAddress ?? null,
        dropoff_lat: m.to.latitude,
        dropoff_lng: m.to.longitude,
        dropoff_address: m.dropoffAddress ?? null,
      },
    })),
  };
}

export function candidate(id: string, members: MemberSpec[]): MatchCandidate {
  return {
    pool: { id, vehicle_type: 'CAR', current_passengers: members.length, max_passengers: 3 } as Pool,
    members: members.map((m, i) => ({
      rideId: m.rideId,
      userId: m.userId,
      joinedAt: m.joinedAt ?? secondsAgo(10 - i),
      pickup: m.from,
      dropoff: m.to,
      pickupAddress: m.pickupAddress ?? null,
      dropoffAddress: m.dropoffAddress ?? null,
    })),
  };
}

/*
 * Road tables for one member M and the new rider N. Points: 0 = M pickup,
 * 1 = M drop-off, 2 = N pickup, 3 = N drop-off. Built from positions along
 * one road (seconds): forward legs cost the gap, going back costs the gap
 * + 120 s; distances are 10 m per second, +600 m going back.
 */

// T1: N rides inside M's trip (0 → 300 → 900 → 1200). Best: M↑ N↑ N↓ M↓,
// 300 + 600 + 300 = 1200 s, 12 000 m; baseline 12 000 m, so it adds nothing.
export const T1: LegTable = {
  durations: [
    [0, 1200, 300, 900],
    [1320, 0, 1020, 420],
    [420, 900, 0, 600],
    [1020, 300, 720, 0],
  ],
  distances: [
    [0, 12000, 3000, 9000],
    [12600, 0, 9600, 3600],
    [3600, 9000, 0, 6000],
    [9600, 3000, 6600, 0],
  ],
};

// T2: like T1, but N's pickup is 100 s / 1000 m off the road. Best: M↑ N↑ N↓ M↓,
// 400 + 700 + 300 = 1400 s, 14 000 m: M loses 200 s (limit 300), and it adds
// 2000 m (limit 75 % of 7000).
export const T2: LegTable = {
  durations: [
    [0, 1200, 400, 900],
    [1320, 0, 1120, 420],
    [520, 1000, 0, 700],
    [1020, 300, 820, 0],
  ],
  distances: [
    [0, 12000, 4000, 9000],
    [12600, 0, 10600, 3600],
    [4600, 10000, 0, 7000],
    [9600, 3000, 7600, 0],
  ],
};

// T4: T2 with the roles swapped - M is the short, off-road trip inside N's.
// Best: N↑ M↑ M↓ N↓, 400 + 700 + 300 = 1400 s. N: solo 1200 s, pooled
// 1400 s, +200 s; picked up first.
export const T4: LegTable = {
  durations: [
    [0, 700, 520, 1000],
    [820, 0, 1020, 300],
    [400, 900, 0, 1200],
    [1120, 420, 1320, 0],
  ],
  distances: [
    [0, 7000, 4600, 10000],
    [7600, 0, 9600, 3000],
    [4000, 9000, 0, 12000],
    [10600, 3600, 12600, 0],
  ],
};

// T5: N's pickup is 175 s / 1750 m off the road. The only order within the
// added-driving limit, M↑ N↑ N↓ M↓ (475 + 775 + 300 = 1550 s), costs M 350 s:
// inside the screen (450 s) but over the base limit (300 s).
export const T5: LegTable = {
  durations: [
    [0, 1200, 475, 900],
    [1320, 0, 1195, 420],
    [595, 1075, 0, 775],
    [1020, 300, 895, 0],
  ],
  distances: [
    [0, 12000, 4750, 9000],
    [12600, 0, 11350, 3600],
    [5350, 10750, 0, 7750],
    [9600, 3000, 8350, 0],
  ],
};

export const withNullCell = (table: LegTable, from: number, to: number): LegTable => ({
  durations: table.durations.map((row, i) => row.map((cell, j) => (i === from && j === to ? null : cell))),
  distances: table.distances.map((row, i) => row.map((cell, j) => (i === from && j === to ? null : cell))),
});

export const emptyTable = (size: number): LegTable => ({
  durations: Array.from({ length: size }, () => Array(size).fill(null)),
  distances: Array.from({ length: size }, () => Array(size).fill(null)),
});
