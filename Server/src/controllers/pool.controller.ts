import { Response, NextFunction } from 'express';
import { AuthRequest } from '../middleware/auth';
import { supabaseAdmin } from '../config/supabase';
import {
  GoogleCheckStats,
  InvalidCoordinatesError,
  MatchCandidate,
  MatchMember,
  PinNotRoutableError,
  PoolMatchOutcome,
  poolMatchingService,
} from '../services/poolMatching.service';
import { OsrmUnavailableError } from '../services/osrm.service';
import { rideEstimationService, PoolMemberLocation } from '../services/rideEstimation.service';
import { lookupTimeService, SEARCH_TIMING } from '../services/lookupTime.service';
import { penaltyService } from '../services/penalty.service';
import { notificationService } from '../services/notification.service';
import {
  extractLocationName,
  NotPoolMemberError,
  PreviewStop,
  smartRouteService,
  toRouteTotals,
} from '../services/smartRoute.service';
import { googleMapsService } from '../services/googleMaps.service';
import { priyoSathiService } from '../services/priyoSathi.service';
import { CreatePoolRequest, Pool, PoolStatus, Ride, RideStatus, Location, VehicleType } from '../types';
import { CONSTANTS } from '../config/constants';
import { h3Utils } from '../utils/h3.utils';
import { resolveGenderRestriction } from '../utils/genderRestriction';
import { logger } from '../utils/logger';
import { toPoolMemberRoutes } from '../utils/poolRoutes';
import { NEW_RIDER_ID, parseStoredStops, toStoredStops } from '../utils/stopOrder';
import { joinFilterRejection, joinRejectionFor } from '../utils/joinRules';

import { createdResponse, errorResponse, successResponse, unauthorizedResponse } from '../utils/response';

export class PoolController {
  async searchPools(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, vehicle_type, gender_restriction } = req.query;

      if (!pickup_lat || !pickup_lng || !dropoff_lat || !dropoff_lng || !vehicle_type) {
        return errorResponse(res, 'MISSING_PARAMS', 'Missing required parameters', 400);
      }

      const pickup: Location = {
        latitude: parseFloat(pickup_lat as string),
        longitude: parseFloat(pickup_lng as string),
      };
      const dropoff: Location = {
        latitude: parseFloat(dropoff_lat as string),
        longitude: parseFloat(dropoff_lng as string),
      };

      // A female-only search is honoured only if the stored profile backs it.
      const genderRestriction = await resolveGenderRestriction(userId, gender_restriction as string);

      // Record ride intent for Priyo Sathi visibility (search flow)
      await priyoSathiService.setUserRideIntent(userId, pickup, dropoff);

      const searchResult = await poolMatchingService.searchPools({
        userId,
        pickup,
        dropoff,
        vehicleType: vehicle_type as VehicleType,
        genderRestriction,
      });

      successResponse(res, {
        pools: searchResult.matches,
        alternatives: searchResult.alternatives,
        analytics: searchResult.analytics,
        metadata: searchResult.metadata,
        has_matches: searchResult.hasMatches,
        total_found: searchResult.totalPoolsFound,
        routing_unavailable: searchResult.routingUnavailable,
      });
    } catch (error) {
      if (error instanceof PinNotRoutableError) {
        return errorResponse(res, error.code, 'No road near your pin. Move it onto a street a car can reach.', 422);
      }
      if (error instanceof InvalidCoordinatesError) {
        return errorResponse(res, error.code, error.message, 400);
      }
      next(error);
    }
  }

  async createPool(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const cooldownStatus = await penaltyService.isUserInCooldown(userId);
      if (cooldownStatus.inCooldown) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'COOLDOWN_ACTIVE',
            message: `You are in a cooldown period. Please wait ${Math.ceil(cooldownStatus.remainingSeconds / 60)} minutes.`,
            ends_at: cooldownStatus.endsAt,
          },
          timestamp: new Date().toISOString(),
        });
      }

      const poolData: CreatePoolRequest = req.body;

      // Capacity is a property of the vehicle type, not of the request.
      const maxPassengers = CONSTANTS.VEHICLE_CAPACITY[poolData.vehicle_type as VehicleType];
      const genderRestriction = await resolveGenderRestriction(userId, poolData.gender_restriction);

      const pickup = {
        latitude: poolData.pickup_lat,
        longitude: poolData.pickup_lng,
      };

      const destination = {
        latitude: poolData.destination_lat,
        longitude: poolData.destination_lng,
      };

      const destinationH3 = h3Utils.latLngToH3(destination, 7);
      const pickupH3 = h3Utils.latLngToH3(pickup, 9);
      const dropoffH3 = h3Utils.latLngToH3(destination, 7);

      logger.info(`[Pool] Creating pool with destination H3: ${destinationH3}, vehicle: ${poolData.vehicle_type}, gender: ${genderRestriction}, capacity: ${maxPassengers}`);

      // Calculate initial fare based on pickup to destination
      // This ensures consistent pricing for all pool members with same route
      const rideEstimate = await rideEstimationService.getRideEstimate(
        pickup,
        destination,
        poolData.vehicle_type as VehicleType,
        CONSTANTS.MIN_PASSENGERS // Initial estimate for a two-rider pool
      );

      // First, create a ride for the pool creator
      // Use location name instead of address for better user-friendliness in co-rider views
      const { data: creatorRide, error: rideError } = await supabaseAdmin
        .from('rides')
        .insert({
          user_id: userId,
          pickup_lat: poolData.pickup_lat,
          pickup_lng: poolData.pickup_lng,
          pickup_address: poolData.pickup_name || poolData.pickup_address,
          pickup_h3_index: pickupH3,
          dropoff_lat: poolData.destination_lat,
          dropoff_lng: poolData.destination_lng,
          dropoff_address: poolData.destination_name || poolData.destination_address,
          dropoff_h3_index: dropoffH3,
          vehicle_type: poolData.vehicle_type,
          gender_restriction: genderRestriction,
          status: 'CREATING_POOL',
          distance_km: rideEstimate.distanceKm,
        })
        .select()
        .single();

      if (rideError) {
        logger.error(`[Pool] Failed to create ride for pool creator: ${rideError.message}`);
        throw rideError;
      }

      const { data: pool, error } = await supabaseAdmin
        .from('pools')
        .insert({
          creator_user_id: userId,
          pickup_lat: poolData.pickup_lat,
          pickup_lng: poolData.pickup_lng,
          pickup_address: poolData.pickup_name || poolData.pickup_address,
          pickup_h3_index: pickupH3,
          destination_lat: poolData.destination_lat,
          destination_lng: poolData.destination_lng,
          destination_address: poolData.destination_name || poolData.destination_address,
          destination_h3_index: destinationH3,
          vehicle_type: poolData.vehicle_type,
          max_passengers: maxPassengers,
          gender_restriction: genderRestriction,
          current_passengers: 1,
          status: 'WAITING_FOR_RIDERS' as PoolStatus,
          fare_per_person: rideEstimate.fareEstimates.with2Passengers,
          base_distance_km: rideEstimate.distanceKm,
          base_duration_minutes: rideEstimate.durationMinutes,
          // The creator's own two stops; every join re-plans the order.
          stop_order: toStoredStops([
            { rideId: creatorRide.id, type: 'PICKUP' },
            { rideId: creatorRide.id, type: 'DROPOFF' },
          ]),
        })
        .select()
        .single();

      if (error) {
        throw error;
      }

      // The creator's ride sits at PENDING while its pool waits for co-riders.
      // It becomes MATCHED once another rider joins.
      await supabaseAdmin
        .from('rides')
        .update({ pool_id: pool.id, status: 'PENDING' })
        .eq('id', creatorRide.id);

      // Add the creator as the first pool member with ride_id
      const { error: memberError } = await supabaseAdmin
        .from('pool_members')
        .insert({
          pool_id: pool.id,
          user_id: userId,
          ride_id: creatorRide.id,
          join_type: 'INITIAL',
          joined_at: new Date().toISOString(),
        });

      if (memberError) {
        logger.warn(`Failed to add creator as pool member: ${memberError.message}`);
      }

      // Start the 2-phase server-side timer (30s initial + 10s extended = 40s total)
      lookupTimeService.startLookupTimer(pool.id);

      // Do NOT auto-notify Priyo Sathi companions here.
      // Priyo Sathi invites should only be sent explicitly by the user.

      createdResponse(res, {
        pool,
        ride: creatorRide,
        search_timing: {
          initial_seconds: SEARCH_TIMING.INITIAL_SECONDS,
          extended_seconds: SEARCH_TIMING.EXTENDED_SECONDS,
          total_seconds: SEARCH_TIMING.TOTAL_SECONDS,
          expires_at: new Date(Date.now() + SEARCH_TIMING.TOTAL_SECONDS * 1000).toISOString(),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async joinPool(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;
      const { ride_id } = req.body;

      const cooldownStatus = await penaltyService.isUserInCooldown(userId);
      if (cooldownStatus.inCooldown) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'COOLDOWN_ACTIVE',
            message: `You are in a cooldown period. Please wait ${Math.ceil(cooldownStatus.remainingSeconds / 60)} minutes.`,
            ends_at: cooldownStatus.endsAt,
          },
          timestamp: new Date().toISOString(),
        });
      }

      const { data: ride, error: rideError } = await supabaseAdmin
        .from('rides')
        .select('*')
        .eq('id', ride_id)
        .eq('user_id', userId)
        .single();

      if (rideError || !ride) {
        return errorResponse(res, 'RIDE_NOT_FOUND', 'Ride not found', 404);
      }

      // Advance riders are auto-assigned; they never pick a pool by hand.
      if (ride.booking_type === 'ADVANCE') {
        return errorResponse(res, 'ADVANCE_BOOKING_AUTO_ASSIGNED', 'Scheduled bookings are matched automatically and cannot join a pool manually', 400);
      }

      const candidate = await poolMatchingService.loadCandidate(poolId);
      if (!candidate) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }
      const { pool } = candidate;

      // A repeated request for a join that went through (the app retries after
      // a timeout or a 5xx): answer as joined. Refusing it would make the app
      // cancel a ride that is in the pool.
      if (ride.pool_id === poolId && candidate.members.some((member) => member.rideId === ride.id)) {
        return successResponse(res, {
          pool_id: poolId,
          fare_per_person: pool.fare_per_person,
          current_passengers: pool.current_passengers,
          stop_order: parseStoredStops((pool as Pool & { stop_order?: unknown }).stop_order) ?? [],
          already_joined: true,
        });
      }

      // One line per join for tuning the rules: no coordinates or ids.
      const logJoin = (result: string, fields: Record<string, unknown> = {}) =>
        logger.info('[Match] join', {
          result,
          basic_filter_rejections: 0,
          valid_pool_count: 0,
          final_join_conflicts: 0,
          rejection_reason_counts: {},
          rule_set: null,
          google_requests: 0,
          google_failures: 0,
          google_rejections: 0,
          ...fields,
        });

      const now = new Date();
      const filtered = await joinFilterRejection(candidate, ride as Ride, userId, now);
      if (filtered) {
        logJoin(filtered.code, { basic_filter_rejections: 1 });
        return errorResponse(res, filtered.code, filtered.message, 400);
      }

      // The match again, on the ride row's own coordinates and this moment's limits.
      const rider = {
        rideId: NEW_RIDER_ID,
        pickup: { latitude: ride.pickup_lat, longitude: ride.pickup_lng },
        dropoff: { latitude: ride.dropoff_lat, longitude: ride.dropoff_lng },
      };
      const matchStartedAt = Date.now();
      const google: GoogleCheckStats = { requests: 0, latencyMs: 0, failures: 0, rejections: 0 };
      let outcome: PoolMatchOutcome;
      try {
        outcome = await poolMatchingService.matchPool(candidate, rider, { now, google: 'fetch', stats: google });
      } catch (error) {
        if (error instanceof OsrmUnavailableError) {
          logJoin(error.code);
          return errorResponse(res, error.code, 'Road routing is unavailable right now. Please try again shortly.', 503);
        }
        if (error instanceof PinNotRoutableError) {
          logJoin(error.code);
          return errorResponse(res, error.code, 'No road near your pickup or drop-off. Move the pin onto a street a car can reach.', 422);
        }
        if (error instanceof InvalidCoordinatesError) {
          logJoin(error.code);
          return errorResponse(res, error.code, error.message, 400);
        }
        throw error;
      }

      const matchFields = {
        match_ms: Date.now() - matchStartedAt,
        google_requests: google.requests,
        google_latency_ms: google.latencyMs,
        google_failures: google.failures,
        google_rejections: google.rejections,
        rule_set: outcome.ruleSet,
        traffic_checked: outcome.result.trafficChecked,
        osrm_leg_seconds: outcome.osrmLegSeconds,
        google_leg_seconds: outcome.googleLegSeconds,
      };
      if (!outcome.result.valid) {
        logJoin('ROUTE_NOT_COMPATIBLE', {
          ...matchFields,
          rejection_reason_counts: { [outcome.result.rejectionReason ?? 'UNKNOWN']: 1 },
        });
        return res.status(400).json({
          success: false,
          error: {
            code: 'ROUTE_NOT_COMPATIBLE',
            message: 'This pool no longer fits your trip',
            reason: outcome.result.rejectionReason,
          },
          timestamp: new Date().toISOString(),
        });
      }

      // The RPC saves this order only if the pool still has exactly these
      // riders; otherwise it refuses with POOL_CHANGED.
      const stopOrder = toStoredStops(outcome.result.stopOrder, { [NEW_RIDER_ID]: ride.id });
      const { data: joinResult, error: joinError } = await supabaseAdmin.rpc('atomic_join_pool', {
        p_pool_id: poolId,
        p_user_id: userId,
        p_ride_id: ride.id,
        p_stop_order: stopOrder,
        p_join_window_seconds: SEARCH_TIMING.TOTAL_SECONDS,
      });

      if (joinError) {
        // Anything the locked re-check rejected comes back as a code the
        // client can show and then refresh the pool list.
        const rejection = joinRejectionFor(joinError.message);
        logJoin(rejection?.code ?? 'JOIN_FAILED', { ...matchFields, valid_pool_count: 1, final_join_conflicts: rejection ? 1 : 0 });
        if (rejection) {
          return res.status(400).json({
            success: false,
            error: { code: rejection.code, message: rejection.message },
            timestamp: new Date().toISOString(),
          });
        }
        throw joinError;
      }

      // The fare, from the road totals along the order just saved.
      const riders: PoolMemberLocation[] = [
        ...candidate.members.map((member) => ({
          userId: member.userId,
          pickup: member.pickup,
          dropoff: member.dropoff,
          pickupAddress: member.pickupAddress ?? undefined,
          dropoffAddress: member.dropoffAddress ?? undefined,
        })),
        {
          userId,
          pickup: rider.pickup,
          dropoff: rider.dropoff,
          pickupAddress: ride.pickup_address ?? undefined,
          dropoffAddress: ride.dropoff_address ?? undefined,
        },
      ];
      const fareResult = await rideEstimationService.recalculatePoolFare(
        riders,
        pool.vehicle_type,
        toRouteTotals(outcome.osrmTotals!)
      );
      const farePerPerson = fareResult.farePerPerson;

      await supabaseAdmin
        .from('pools')
        .update({
          fare_per_person: farePerPerson,
          updated_at: new Date().toISOString(),
        })
        .eq('id', poolId);

      // Everyone in the pool now shares it.
      await supabaseAdmin
        .from('rides')
        .update({
          status: 'MATCHED' as RideStatus,
          updated_at: new Date().toISOString(),
        })
        .in('id', [...candidate.members.map((member) => member.rideId), ride.id]);

      // Tell the others about their new fare.
      let creatorNotified = false;
      for (const member of candidate.members) {
        if (member.userId === userId) continue;
        await notificationService.sendPushNotification(member.userId, {
          title: 'Fare Updated - New Rider Joined!',
          message: `A new rider joined your pool. Your fare is now ৳${farePerPerson} per person.`,
          type: 'POOL_MATCH',
          metadata: { poolId, farePerPerson, newPassengers: joinResult.current_passengers },
        });
        if (member.userId === pool.creator_user_id) {
          creatorNotified = true;
        }
      }

      // Pool transitions (full pool → driver search) follow from the join.
      await lookupTimeService.handleMemberJoined(poolId);

      if (!creatorNotified) {
        await notificationService.sendPoolFoundNotification(pool.creator_user_id, poolId);
      }

      logJoin('JOINED', { ...matchFields, valid_pool_count: 1 });

      const you = outcome.result.riders.find((timing) => timing.rideId === NEW_RIDER_ID);
      successResponse(res, {
        pool_id: poolId,
        member_id: joinResult.member_id,
        fare_per_person: farePerPerson,
        current_passengers: joinResult.current_passengers,
        stop_order: stopOrder,
        your_extra_minutes: Math.round((you?.extraSeconds ?? 0) / 60),
        traffic_checked: outcome.result.trafficChecked,
      });
    } catch (error) {
      next(error);
    }
  }

  async getPool(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;

      const { data: pool, error } = await supabaseAdmin
        .from('pools')
        .select(`
          *,
          pool_members(
            id,
            user_id,
            ride_id,
            join_type,
            join_score,
            is_front_route,
            joined_at,
            left_at
          ),
          vehicles(vehicle_number, model, color),
          driver:users!driver_id(id, full_name, average_rating)
        `)
        .eq('id', poolId)
        .single();

      if (error) {
        logger.warn(`[Pool] Error fetching pool ${poolId}: ${error.message}`);
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }

      if (!pool) {
        logger.warn(`[Pool] Pool ${poolId} not found in database`);
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }

      // Filter out members who have left (left_at IS NOT NULL)
      if (pool.pool_members) {
        pool.pool_members = pool.pool_members.filter((m: any) => m.left_at === null);
      }

      // Fetch user details for pool members separately to avoid join issues
      if (pool.pool_members && pool.pool_members.length > 0) {
        const userIds = pool.pool_members.map((m: any) => m.user_id);
        const rideIds = pool.pool_members.map((m: any) => m.ride_id).filter(Boolean);
        
        // Fetch user profiles
        const { data: users } = await supabaseAdmin
          .from('users')
          .select('id, full_name')
          .in('id', userIds);
        
        // Fetch ride details
        const { data: rides } = rideIds.length > 0 
          ? await supabaseAdmin
              .from('rides')
              .select('id, pickup_lat, pickup_lng, pickup_address, dropoff_lat, dropoff_lng, dropoff_address')
              .in('id', rideIds)
          : { data: [] };
        
        // Attach user and ride info to pool members
        pool.pool_members = pool.pool_members.map((member: any) => ({
          ...member,
          user: users?.find((u: any) => u.id === member.user_id) || null,
          ride: rides?.find((r: any) => r.id === member.ride_id) || null,
        }));
      }

      // Calculate search timing based on pool creation time (single source of truth)
      // This works even if server restarted and timer is not in memory
      const searchTiming = pool.status === 'WAITING_FOR_RIDERS' && pool.created_at
        ? lookupTimeService.calculateTimerFromCreatedAt(pool.created_at)
        : null;

      successResponse(res, {
        pool,
        search_timing: searchTiming,
      });
    } catch (error) {
      next(error);
    }
  }

  async leavePool(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;

      const { data: result, error } = await supabaseAdmin.rpc('atomic_leave_pool', {
        p_pool_id: poolId,
        p_user_id: userId,
      });

      if (error) {
        throw error;
      }

      if (!result.success) {
        if (result.reason === 'NOT_MEMBER') {
          return errorResponse(res, 'NOT_IN_POOL', result.message, 404);
        }
        if (result.reason === 'RIDE_IN_PROGRESS') {
          return errorResponse(res, 'RIDE_IN_PROGRESS', result.message, 400);
        }
        return res.status(400).json({
          success: false,
          error: { code: result.reason, message: result.message },
          timestamp: new Date().toISOString(),
        });
      }

      const { data: ride } = await supabaseAdmin
        .from('rides')
        .select('created_at')
        .eq('id', result.ride_id)
        .single();

      if (ride) {
        const penaltyResult = await penaltyService.recordCancellation(
          userId,
          result.ride_id,
          ride.created_at
        );

        if (penaltyResult.penaltyApplied) {
          await notificationService.sendPushNotification(userId, {
            title: 'Cooldown Applied',
            message: 'Due to multiple cancellations, you have a 7-minute cooldown.',
            type: 'SYSTEM',
            metadata: { cooldown_ends_at: penaltyResult.cooldownEndsAt },
          });
        }
      }

      // Apply Priyo Sathi cancellation penalty (if applicable)
      // Per requirements: "If one Priyo Sathi cancels, the other friend gets charged"
      const priyoSathiPenalty = await priyoSathiService.applyPriyoSathiCancellationPenalty(
        userId,
        result.ride_id,
        poolId
      );
      if (priyoSathiPenalty.penaltyApplied) {
        logger.info(`[Pool] Priyo Sathi penalty applied: ${priyoSathiPenalty.reason}`);
      }

      // Check remaining active members (those who haven't left)
      const { data: poolWithMembers } = await supabaseAdmin
        .from('pools')
        .select(`
          *,
          pool_members(user_id, ride_id, left_at)
        `)
        .eq('id', poolId)
        .single();

      // Filter to only active members (left_at IS NULL)
      const activeMembers = poolWithMembers?.pool_members?.filter((m: any) => m.left_at === null) || [];
      
      // If no members remain (user was alone) or only 1 member remains, auto-cancel the pool
      if (activeMembers.length <= 1) {
        logger.info(`[Pool] ${activeMembers.length} member(s) left in pool ${poolId}, auto-cancelling pool`);
        
        // Cancel the lookup timer
        lookupTimeService.cancelLookupTimer(poolId);
        
        // Update pool status to CANCELLED
        await supabaseAdmin
          .from('pools')
          .update({
            status: 'CANCELLED' as PoolStatus,
            updated_at: new Date().toISOString(),
          })
          .eq('id', poolId);
        
        // Notify driver if one was assigned
        if (poolWithMembers?.driver_id) {
          await notificationService.sendPushNotification(poolWithMembers.driver_id, {
            title: 'Pool Cancelled',
            message: 'The pool was cancelled because all riders have left.',
            type: 'POOL_CANCELLED',
            metadata: { poolId, reason: 'all_riders_left' },
          });
          logger.info(`[Pool] Notified driver ${poolWithMembers.driver_id} that pool ${poolId} was cancelled`);
        }
        
        // If there's 1 remaining member (not the user who left), cancel their ride and notify them
        if (activeMembers.length === 1) {
          const lastMember = activeMembers[0];
          
          // Cancel the last member's ride
          if (lastMember.ride_id) {
            await supabaseAdmin
              .from('rides')
              .update({
                pool_id: null,
                status: 'CANCELLED' as RideStatus,
                cancelled_reason: 'Pool cancelled - not enough riders',
                updated_at: new Date().toISOString(),
              })
              .eq('id', lastMember.ride_id);
          }
          
          // Notify the remaining member that pool was cancelled
          await notificationService.sendPushNotification(lastMember.user_id, {
            title: 'Pool Cancelled',
            message: 'Your pool was automatically cancelled because all other riders left.',
            type: 'POOL_CANCELLED',
            metadata: { poolId, reason: 'not_enough_riders' },
          });
        }
        
        successResponse(res, { 
          message: 'Left pool successfully',
          pool_cancelled: true,
          reason: activeMembers.length === 0 ? 'You were the only member - pool cancelled' : 'Only 1 member remaining - pool auto-cancelled',
        });
        return;
      }

      // If more than 1 member remains, recalculate fare
      if (activeMembers.length > 1) {
        const rideIds = activeMembers.map((m: any) => m.ride_id).filter(Boolean);
        const { data: memberRides } = await supabaseAdmin
          .from('rides')
          .select('*')
          .in('id', rideIds);

        if (memberRides && memberRides.length > 0) {
          const members: PoolMemberLocation[] = memberRides.map((r: any) => ({
            userId: r.user_id,
            pickup: { latitude: r.pickup_lat, longitude: r.pickup_lng },
            dropoff: { latitude: r.dropoff_lat, longitude: r.dropoff_lng },
            pickupAddress: r.pickup_address,
            dropoffAddress: r.dropoff_address,
          }));

          // Without road totals the riders keep their current fare.
          const totals = await smartRouteService.routeTotals(poolId);
          if (totals) {
            const fareResult = await rideEstimationService.recalculatePoolFare(
              members,
              poolWithMembers.vehicle_type as VehicleType,
              totals
            );

            // Update pool with new fare
            await supabaseAdmin
              .from('pools')
              .update({
                fare_per_person: fareResult.farePerPerson,
                updated_at: new Date().toISOString(),
              })
              .eq('id', poolId);

            // Notify remaining members about fare change
            for (const member of activeMembers) {
              await notificationService.sendPushNotification(member.user_id, {
                title: 'Fare Updated - Rider Left',
                message: `A rider left the pool. Your fare is now ৳${fareResult.farePerPerson} per person.`,
                type: 'SYSTEM',
                metadata: { poolId, farePerPerson: fareResult.farePerPerson, remainingPassengers: members.length },
              });
            }
          }
        }
      }

      // Notify driver if one is assigned
      if (poolWithMembers?.driver_id) {
        await notificationService.sendPushNotification(poolWithMembers.driver_id, {
          title: 'Rider Left Pool',
          message: `A rider has left the pool. ${activeMembers.length} rider(s) remaining.`,
          type: 'POOL_MEMBER_LEFT',
          metadata: { 
            poolId, 
            remainingPassengers: activeMembers.length,
            leftUserId: userId,
          },
        });
        logger.info(`[Pool] Notified driver ${poolWithMembers.driver_id} that rider ${userId} left pool ${poolId}`);
      }

      successResponse(res, { message: 'Left pool successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * What joining this pool would mean for the rider, before they join: their
   * fare, trip time and delay, and every stop in the planned order. The match
   * runs on OSRM and at most reuses a traffic result from the search: it never
   * makes a new Google call, and there is no route line.
   */
  async previewPool(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;
      const query = (req as any).validatedQuery || req.query;
      const pickupName = query.pickup_name as string | undefined;
      const dropoffName = query.dropoff_name as string | undefined;
      const viewer = {
        pickup: { latitude: Number(query.pickup_lat), longitude: Number(query.pickup_lng) },
        dropoff: { latitude: Number(query.dropoff_lat), longitude: Number(query.dropoff_lng) },
        pickupAddress: (query.pickup_address as string | undefined) || pickupName || null,
        dropoffAddress: (query.dropoff_address as string | undefined) || dropoffName || null,
      };

      const loaded = await poolMatchingService.loadCandidate(poolId);
      if (!loaded) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }
      // A member previewing their own pool is matched against the others.
      const others = loaded.members.filter((member) => member.userId !== userId);
      const candidate: MatchCandidate = {
        pool: { ...loaded.pool, current_passengers: loaded.pool.current_passengers - (loaded.members.length - others.length) },
        members: others,
      };

      let outcome: PoolMatchOutcome;
      try {
        outcome = await poolMatchingService.matchPool(
          candidate,
          { rideId: NEW_RIDER_ID, pickup: viewer.pickup, dropoff: viewer.dropoff },
          { google: 'reuse-only' }
        );
      } catch (error) {
        if (error instanceof OsrmUnavailableError) {
          return errorResponse(res, error.code, 'Road routing is unavailable right now. Please try again shortly.', 503);
        }
        if (error instanceof PinNotRoutableError) {
          return errorResponse(res, error.code, 'No road near your pickup or drop-off. Move the pin onto a street a car can reach.', 422);
        }
        if (error instanceof InvalidCoordinatesError) {
          return errorResponse(res, error.code, error.message, 400);
        }
        throw error;
      }

      if (!outcome.result.valid) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'ROUTE_NOT_COMPATIBLE',
            message: 'This pool does not fit your trip',
            reason: outcome.result.rejectionReason,
          },
          timestamp: new Date().toISOString(),
        });
      }

      // The fare for the others plus the viewer, on the road totals of that order.
      const riders: PoolMemberLocation[] = [
        ...others.map((member) => ({ userId: member.userId, pickup: member.pickup, dropoff: member.dropoff })),
        { userId, pickup: viewer.pickup, dropoff: viewer.dropoff },
      ];
      const fare = await rideEstimationService.recalculatePoolFare(
        riders,
        loaded.pool.vehicle_type,
        toRouteTotals(outcome.osrmTotals!)
      );
      const yourFare = fare.memberFares.find((member) => member.userId === userId);

      // Your time and distance in the car, on the roads of the planned order.
      const { stopOrder, riders: timings, trafficChecked } = outcome.result;
      const you = timings.find((timing) => timing.rideId === NEW_RIDER_ID);
      const yourPickup = stopOrder.findIndex((stop) => stop.rideId === NEW_RIDER_ID && stop.type === 'PICKUP');
      const yourDropoff = stopOrder.findIndex((stop) => stop.rideId === NEW_RIDER_ID && stop.type === 'DROPOFF');
      const yourMeters = outcome.osrmLegMeters.slice(yourPickup, yourDropoff).reduce((total, meters) => total + meters, 0);

      const byRide = new Map(others.map((member) => [member.rideId, member]));
      const stops = stopOrder.map((stop, index): PreviewStop => {
        const isYou = stop.rideId === NEW_RIDER_ID;
        const trip = isYou ? viewer : byRide.get(stop.rideId)!;
        const isPickup = stop.type === 'PICKUP';
        const address = (isPickup ? trip.pickupAddress : trip.dropoffAddress) ?? null;
        const typedName = isYou ? (isPickup ? pickupName : dropoffName) : undefined;
        return {
          order: index + 1,
          rideId: stop.rideId,
          userId: isYou ? userId : (trip as MatchMember).userId,
          type: stop.type,
          name: typedName || extractLocationName(address),
          address,
          location: isPickup ? trip.pickup : trip.dropoff,
          isCurrentUser: isYou,
        };
      });

      successResponse(res, {
        poolId,
        memberCount: riders.length,
        userEstimate: {
          fare: yourFare?.fare ?? fare.farePerPerson,
          savings: yourFare?.savings ?? fare.breakdown.savings,
          durationMinutes: Math.round((you?.pooledDurationSeconds ?? 0) / 60),
          distanceKm: Math.round(yourMeters / 100) / 10,
          extraMinutes: Math.round((you?.extraSeconds ?? 0) / 60),
        },
        stops,
        trafficChecked,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * The pool's trip in its stored stop order, with each stop's progress and
   * the road totals. Only the pool's members and its driver may see it.
   */
  async getPoolRoute(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;
      const route = await smartRouteService.getStoredRoute(poolId, userId, { withTotals: true });
      if (!route) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }

      successResponse(res, route);
    } catch (error) {
      if (error instanceof NotPoolMemberError) {
        return errorResponse(res, error.code, error.message, 403);
      }
      next(error);
    }
  }

  /**
   * Recalculate fare for a pool after membership changes
   * Called automatically when someone joins or leaves
   */
  async recalculateFare(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;

      // Get pool with members and their rides
      const { data: pool, error: poolError } = await supabaseAdmin
        .from('pools')
        .select(`
          *,
          pool_members(user_id, ride_id, left_at)
        `)
        .eq('id', poolId)
        .single();

      if (poolError || !pool) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }

      // Riders who left no longer share the fare.
      const activeMembers = (pool.pool_members || []).filter((m: any) => !m.left_at);
      const rideIds = activeMembers.map((m: any) => m.ride_id).filter(Boolean);
      
      if (rideIds.length === 0) {
        return successResponse(res, {
          poolId,
          farePerPerson: 0,
          totalFare: 0,
          memberCount: 0,
          message: 'No members in pool',
        });
      }

      const { data: rides, error: ridesError } = await supabaseAdmin
        .from('rides')
        .select('*')
        .in('id', rideIds);

      if (ridesError || !rides) {
        return errorResponse(res, 'RIDES_FETCH_ERROR', 'Failed to fetch member rides', 500);
      }

      // Build member locations
      const members: PoolMemberLocation[] = toPoolMemberRoutes(rides);

      // Without road totals the fare stays as it is.
      const totals = await smartRouteService.routeTotals(poolId);
      if (!totals) {
        return successResponse(res, {
          poolId,
          farePerPerson: pool.fare_per_person,
          memberCount: members.length,
          message: 'Road routing is unavailable, so the fare was not recalculated',
        });
      }

      // Recalculate fare
      const fareResult = await rideEstimationService.recalculatePoolFare(
        members,
        pool.vehicle_type as VehicleType,
        totals
      );

      // Update pool with new fare
      await supabaseAdmin
        .from('pools')
        .update({
          fare_per_person: fareResult.farePerPerson,
          updated_at: new Date().toISOString(),
        })
        .eq('id', poolId);

      // Notify all pool members about fare change
      for (const member of activeMembers) {
        if (member.user_id !== userId) {
          await notificationService.sendPushNotification(member.user_id, {
            title: 'Fare Updated',
            message: `Pool fare updated to ৳${fareResult.farePerPerson} per person`,
            type: 'SYSTEM',
            metadata: { poolId, farePerPerson: fareResult.farePerPerson },
          });
        }
      }

      successResponse(res, {
        poolId,
        farePerPerson: fareResult.farePerPerson,
        totalFare: fareResult.totalFare,
        memberCount: members.length,
        breakdown: fareResult.breakdown,
        memberFares: fareResult.memberFares,
        message: `Fare recalculated for ${members.length} members`,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * @deprecated Server now automatically handles extended search phase
   * This endpoint is kept for backward compatibility but does nothing
   * The 2-phase timer (30s initial + 10s extended) runs automatically on the server
   */
  async extendSearch(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;

      // Get the pool to return current status
      const { data: pool, error: poolError } = await supabaseAdmin
        .from('pools')
        .select('id, status, created_at')
        .eq('id', poolId)
        .single();

      if (poolError || !pool) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }

      // Return current search timing - server handles extension automatically
      const searchTiming = pool.status === 'WAITING_FOR_RIDERS' && pool.created_at
        ? lookupTimeService.calculateTimerFromCreatedAt(pool.created_at)
        : null;

      successResponse(res, {
        message: 'Server handles extended search automatically',
        current_status: pool.status,
        search_timing: searchTiming,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * @deprecated Server now automatically handles search completion
   * This endpoint is kept for backward compatibility but does nothing
   * The server automatically transitions or cancels the pool after the 40-second timer
   */
  async completeSearch(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;

      // Get the pool
      const { data: pool, error: poolError } = await supabaseAdmin
        .from('pools')
        .select('id, status, created_at, current_passengers')
        .eq('id', poolId)
        .single();

      if (poolError || !pool) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }

      // Return current status - server handles completion automatically
      const searchTiming = pool.status === 'WAITING_FOR_RIDERS' && pool.created_at
        ? lookupTimeService.calculateTimerFromCreatedAt(pool.created_at)
        : null;

      successResponse(res, {
        message: 'Server handles search completion automatically',
        current_status: pool.status,
        current_passengers: pool.current_passengers,
        search_timing: searchTiming,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Google Maps links for the pool's trip, in the stored order: the next stop
   * (the default button), the whole remaining trip, and a rider's overview.
   * The Google Maps app picks the roads and handles the traffic; opening it is
   * free. Members and the driver only.
   */
  async getNavigationDeepLink(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { poolId } = req.params;
      const route = await smartRouteService.getStoredRoute(poolId, userId);
      if (!route) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }
      if (route.stops.length === 0) {
        return errorResponse(res, 'NO_MEMBERS', 'Pool has no active members with rides', 400);
      }

      const remaining = route.stops.filter((stop) => !stop.done);
      const nextStop = remaining[0] ?? null;
      const links = {
        nextStop: nextStop ? googleMapsService.buildNextStopLinks(nextStop.location) : null,
        wholeTrip: googleMapsService.buildWholeTripLink(remaining.map((stop) => stop.location)),
        // Once every stop is done, the overview shows the trip that was driven.
        overview: googleMapsService.buildOverviewLink((remaining.length > 0 ? remaining : route.stops).map((stop) => stop.location)),
      };

      // Old app builds open navigationUrl / platformLinks: the next stop, or the overview at the end.
      const overviewLinks = { universal: links.overview ?? '', android: links.overview ?? '' };
      successResponse(res, {
        poolId,
        nextStop,
        links,
        navigationUrl: links.nextStop?.universal ?? links.overview,
        platformLinks: links.nextStop ?? overviewLinks,
        orderedStops: route.stops,
      });
    } catch (error) {
      if (error instanceof NotPoolMemberError) {
        return errorResponse(res, error.code, error.message, 403);
      }
      next(error);
    }
  }
}

export const poolController = new PoolController();
