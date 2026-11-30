/**
 * What every way into a pool re-checks before the match: a normal join and a
 * Priyo Sathi accept alike. The search result is never trusted, and
 * atomic_join_pool checks most of these once more under the pool's row lock.
 */
import { poolMatchingService, MatchCandidate } from '../services/poolMatching.service';
import { GenderPreference, PoolStatus, VehicleType } from '../types';
import { resolveGenderRestriction } from './genderRestriction';

/**
 * Rejections raised by atomic_join_pool and by these filters. The pool state
 * can change between discovery and the join, so each reason gets its own
 * code and the client refreshes the list after any of them.
 */
export const JOIN_REJECTIONS = [
  { code: 'POOL_FULL', message: 'Pool is full' },
  { code: 'POOL_NO_LONGER_ACTIVE', message: 'This scheduled pool is no longer open for joining' },
  { code: 'POOL_NO_LONGER_JOINABLE', message: 'Pool is no longer accepting riders' },
  { code: 'GENDER_NOT_COMPATIBLE', message: 'This pool is restricted to female riders' },
  // Also a rider who left: pool_members keeps one row per rider and pool.
  { code: 'ALREADY_IN_POOL', message: 'You have already joined this pool' },
  { code: 'POOL_NOT_FOUND', message: 'Pool not found' },
  { code: 'POOL_CHANGED', message: 'The pool changed while you were joining. Pick a pool again.' },
  { code: 'VEHICLE_TYPE_MISMATCH', message: 'This pool uses a different vehicle' },
  { code: 'RIDE_NOT_AVAILABLE', message: 'This ride is not yours or is already in a pool' },
];

export type JoinRejection = (typeof JOIN_REJECTIONS)[number];

export const joinRejection = (code: string): JoinRejection =>
  JOIN_REJECTIONS.find((rejection) => rejection.code === code)!;

/** The rejection an atomic_join_pool error carries, if it is one of ours. */
export const joinRejectionFor = (message: string | undefined): JoinRejection | undefined =>
  JOIN_REJECTIONS.find((rejection) => message?.includes(rejection.code));

// Pool states a rider can still join; a driver's accept closes the pool.
const JOINABLE_STATUSES: PoolStatus[] = ['SCHEDULED', 'WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER'];

/** The search's filters again, on server time, for one pool; null when the rider may try. */
export async function joinFilterRejection(
  candidate: MatchCandidate,
  ride: { vehicle_type: VehicleType; gender_restriction: GenderPreference },
  userId: string,
  now: Date
): Promise<JoinRejection | null> {
  const { pool } = candidate;
  if (!JOINABLE_STATUSES.includes(pool.status)) return joinRejection('POOL_NO_LONGER_JOINABLE');
  if (!poolMatchingService.isAdvancePoolJoinableNow(pool, now)) return joinRejection('POOL_NO_LONGER_ACTIVE');
  if (!poolMatchingService.isWithinSearchWindow(pool, now)) return joinRejection('POOL_NO_LONGER_JOINABLE');
  if (poolMatchingService.seatsLeft(candidate) <= 0) return joinRejection('POOL_FULL');
  // atomic_join_pool also refuses a rider who left: pool_members keeps one row per rider.
  if (candidate.members.some((member) => member.userId === userId)) return joinRejection('ALREADY_IN_POOL');
  if (ride.vehicle_type !== pool.vehicle_type) return joinRejection('VEHICLE_TYPE_MISMATCH');

  // FEMALE_ONLY both ways: the pool needs a female profile, and a female-only
  // ride stays in female-only pools.
  const genderOk = pool.gender_restriction === 'FEMALE_ONLY'
    ? (await resolveGenderRestriction(userId, 'FEMALE_ONLY')) === 'FEMALE_ONLY'
    : ride.gender_restriction !== 'FEMALE_ONLY';
  if (!genderOk) return joinRejection('GENDER_NOT_COMPATIBLE');

  return null;
}
