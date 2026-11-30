import { Response, NextFunction } from 'express';
import { AuthRequest } from '../middleware/auth';
import { supabaseAdmin } from '../config/supabase';
import { notificationService } from '../services/notification.service';
import { lookupTimeService, SEARCH_TIMING } from '../services/lookupTime.service';
import { logger } from '../utils/logger';
import {
  InvalidCoordinatesError,
  PinNotRoutableError,
  PoolMatchOutcome,
  poolMatchingService,
} from '../services/poolMatching.service';
import { OsrmUnavailableError } from '../services/osrm.service';
import { NEW_RIDER_ID, toStoredStops } from '../utils/stopOrder';
import { joinFilterRejection, joinRejectionFor } from '../utils/joinRules';
import { resolveGenderRestriction } from '../utils/genderRestriction';
import { AcceptRideInviteSchema } from '../middleware/validation';
import { h3Utils } from '../utils/h3.utils';
import { rideEstimationService, PoolMemberLocation } from '../services/rideEstimation.service';
import { toRouteTotals } from '../services/smartRoute.service';

import { createdResponse, errorResponse, successResponse, unauthorizedResponse } from '../utils/response';

const MAX_PRIYO_SATHI = 5;

export class PriyoSathiController {
  private async resolveInvitePoolId(
    inviteeId: string,
    rideId: string,
    ride: { id: string; user_id: string; pool_id: string | null; created_at?: string }
  ): Promise<string | null> {
    let poolId = ride.pool_id as string | null;

    if (!poolId) {
      const { data: notifications } = await supabaseAdmin
        .from('notifications')
        .select('metadata, created_at')
        .eq('user_id', inviteeId)
        .eq('type', 'MESSAGE')
        .gte('created_at', new Date(Date.now() - 30 * 60 * 1000).toISOString());

      if (notifications && notifications.length > 0) {
        const latestInvite = notifications
          .filter((n: any) => n.metadata?.ride_id === rideId && n.metadata?.pool_id)
          .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];

        if (latestInvite?.metadata?.pool_id) {
          poolId = latestInvite.metadata.pool_id;
        }
      }
    }

    if (!poolId) {
      const { data: member } = await supabaseAdmin
        .from('pool_members')
        .select('pool_id')
        .eq('ride_id', ride.id)
        .is('left_at', null)
        .single();

      if (member?.pool_id) {
        poolId = member.pool_id;
      }
    }

    if (!poolId && ride.created_at) {
      const rideCreatedAt = new Date(ride.created_at).getTime();
      const windowStart = new Date(rideCreatedAt - 5 * 60 * 1000).toISOString();

      const { data: recentPool } = await supabaseAdmin
        .from('pools')
        .select('id')
        .eq('creator_user_id', ride.user_id)
        .in('status', ['WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER'])
        .gte('created_at', windowStart)
        .order('created_at', { ascending: false })
        .limit(1)
        .single();

      if (recentPool?.id) {
        poolId = recentPool.id;
      }
    }

    if (poolId && ride.pool_id !== poolId) {
      await supabaseAdmin.from('rides').update({ pool_id: poolId }).eq('id', ride.id);
    }

    return poolId;
  }

  async addCompanion(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { companion_id } = req.body;

      if (companion_id === userId) {
        return errorResponse(res, 'INVALID_COMPANION', 'Cannot add yourself as a companion', 400);
      }

      const { data: companion, error: companionError } = await supabaseAdmin
        .from('users')
        .select('id, phone')
        .eq('id', companion_id)
        .single();

      if (companionError || !companion) {
        return errorResponse(res, 'COMPANION_NOT_FOUND', 'User not found', 404);
      }

      const { count } = await supabaseAdmin
        .from('priyo_sathi')
        .select('*', { count: 'exact', head: true })
        .eq('user_id', userId)
        .in('status', ['PENDING', 'ACCEPTED']);

      if ((count || 0) >= MAX_PRIYO_SATHI) {
        return errorResponse(res, 'MAX_COMPANIONS_REACHED', `Maximum ${MAX_PRIYO_SATHI} companions allowed`, 400);
      }

      const { data: existing } = await supabaseAdmin
        .from('priyo_sathi')
        .select('id, status')
        .eq('user_id', userId)
        .eq('companion_id', companion_id)
        .single();

      if (existing) {
        if (existing.status === 'ACCEPTED') {
          return errorResponse(res, 'ALREADY_COMPANION', 'Already in your Priyo Sathi list', 400);
        }
        if (existing.status === 'PENDING') {
          return errorResponse(res, 'REQUEST_PENDING', 'Request already pending', 400);
        }
        if (existing.status === 'BLOCKED') {
          return errorResponse(res, 'BLOCKED', 'Cannot add this user', 400);
        }
      }

      const { data: priyoSathi, error: insertError } = await supabaseAdmin
        .from('priyo_sathi')
        .insert({
          user_id: userId,
          companion_id,
          status: 'PENDING',
        })
        .select()
        .single();

      if (insertError) {
        throw insertError;
      }

      await notificationService.sendPushNotification(companion_id, {
        title: 'New Priyo Sathi Request',
        message: 'Someone wants to add you as a Priyo Sathi!',
        type: 'MESSAGE',
        metadata: { priyo_sathi_id: priyoSathi.id, requester_id: userId },
      });

      createdResponse(res, {
        id: priyoSathi.id,
        status: 'PENDING',
        message: 'Priyo Sathi request sent',
      });
    } catch (error) {
      next(error);
    }
  }

  async removeCompanion(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { companionId } = req.params;

      const { error } = await supabaseAdmin
        .from('priyo_sathi')
        .delete()
        .eq('user_id', userId)
        .eq('companion_id', companionId);

      if (error) {
        throw error;
      }

      successResponse(res, { message: 'Companion removed from Priyo Sathi list' });
    } catch (error) {
      next(error);
    }
  }

  async getCompanions(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { data: companions, error } = await supabaseAdmin
        .from('priyo_sathi')
        .select(`
          id,
          companion_id,
          status,
          created_at,
          companion:users!companion_id(id, phone, full_name, average_rating)
        `)
        .eq('user_id', userId)
        .in('status', ['PENDING', 'ACCEPTED'])
        .order('created_at', { ascending: false });

      if (error) {
        throw error;
      }

      successResponse(res, {
        companions: companions || [],
        count: companions?.length || 0,
        max_allowed: MAX_PRIYO_SATHI,
      });
    } catch (error) {
      next(error);
    }
  }

  async getPendingRequests(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { data: requests, error } = await supabaseAdmin
        .from('priyo_sathi')
        .select(`
          id,
          created_at,
          requester:users!user_id(id, phone, full_name, average_rating)
        `)
        .eq('companion_id', userId)
        .eq('status', 'PENDING')
        .order('created_at', { ascending: false });

      if (error) {
        throw error;
      }

      successResponse(res, { pending_requests: requests || [] });
    } catch (error) {
      next(error);
    }
  }

  async respondToRequest(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { requestId } = req.params;
      const { action } = req.body;

      if (!['accept', 'reject'].includes(action)) {
        return errorResponse(res, 'INVALID_ACTION', 'Action must be accept or reject', 400);
      }

      const { data: request, error: fetchError } = await supabaseAdmin
        .from('priyo_sathi')
        .select('id, user_id, status')
        .eq('id', requestId)
        .eq('companion_id', userId)
        .eq('status', 'PENDING')
        .single();

      if (fetchError || !request) {
        return errorResponse(res, 'REQUEST_NOT_FOUND', 'Pending request not found', 404);
      }

      const newStatus = action === 'accept' ? 'ACCEPTED' : 'REJECTED';

      const { error: updateError } = await supabaseAdmin
        .from('priyo_sathi')
        .update({ status: newStatus })
        .eq('id', requestId);

      if (updateError) {
        throw updateError;
      }

      if (action === 'accept') {
        const { count } = await supabaseAdmin
          .from('priyo_sathi')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', userId)
          .eq('companion_id', request.user_id)
          .eq('status', 'ACCEPTED');

        if (count === 0) {
          await supabaseAdmin.from('priyo_sathi').insert({
            user_id: userId,
            companion_id: request.user_id,
            status: 'ACCEPTED',
          });
        }
      }

      await notificationService.sendPushNotification(request.user_id, {
        title: action === 'accept' ? 'Request Accepted!' : 'Request Declined',
        message: action === 'accept' ? 'Your Priyo Sathi request was accepted!' : 'Your Priyo Sathi request was declined.',
        type: 'MESSAGE',
        metadata: { status: newStatus },
      });

      successResponse(res, {
        status: newStatus,
        message: action === 'accept' ? 'Request accepted' : 'Request rejected',
      });
    } catch (error) {
      next(error);
    }
  }

  async inviteToRide(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { companionId } = req.params;
      const { ride_id } = req.body;

      const { data: companion, error: companionError } = await supabaseAdmin
        .from('priyo_sathi')
        .select('companion_id')
        .eq('user_id', userId)
        .eq('companion_id', companionId)
        .eq('status', 'ACCEPTED')
        .single();

      if (companionError || !companion) {
        return errorResponse(res, 'NOT_COMPANION', 'User is not in your Priyo Sathi list', 404);
      }

      // Prevent reverse invites: if companion already invited this user recently
      // AND that ride is still active (not cancelled), block
      const reverseInviteWindow = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const { data: reverseInvites } = await supabaseAdmin
        .from('notifications')
        .select('id, metadata')
        .eq('user_id', userId)
        .eq('type', 'MESSAGE')
        .gte('created_at', reverseInviteWindow)
        .eq('metadata->>inviter_id', companionId)
        .not('metadata->ride_id', 'is', null)
        .limit(5);

      let hasActiveReverseInvite = false;
      if (reverseInvites && reverseInvites.length > 0) {
        const reverseRideIds = reverseInvites
          .map((n: any) => n.metadata?.ride_id)
          .filter(Boolean);

        if (reverseRideIds.length > 0) {
          const { data: activeRides } = await supabaseAdmin
            .from('rides')
            .select('id')
            .in('id', reverseRideIds)
            .not('status', 'eq', 'CANCELLED')
            .limit(1);

          hasActiveReverseInvite = (activeRides?.length || 0) > 0;
        }
      }

      if (hasActiveReverseInvite) {
        const { data: companionUser } = await supabaseAdmin
          .from('users')
          .select('full_name, phone')
          .eq('id', companionId)
          .single();
        const companionName = companionUser?.full_name || companionUser?.phone || 'Your friend';

        return errorResponse(res, 'ALREADY_INVITED_BY_COMPANION', `${companionName} already invited you`, 400);
      }

      const { data: ride, error: rideError } = await supabaseAdmin
        .from('rides')
        .select('id, pool_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng')
        .eq('id', ride_id)
        .eq('user_id', userId)
        .single();

      if (rideError || !ride) {
        return errorResponse(res, 'RIDE_NOT_FOUND', 'Ride not found', 404);
      }

      let poolId = ride.pool_id as string | null;

      if (!poolId) {
        const { data: member } = await supabaseAdmin
          .from('pool_members')
          .select('pool_id')
          .eq('ride_id', ride.id)
          .is('left_at', null)
          .single();

        if (member?.pool_id) {
          poolId = member.pool_id;
          await supabaseAdmin.from('rides').update({ pool_id: poolId }).eq('id', ride.id);
        }
      }

      if (!poolId) {
        const { data: latestPool } = await supabaseAdmin
          .from('pools')
          .select('id, status, current_passengers, max_passengers')
          .eq('creator_user_id', userId)
          .in('status', ['WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER'])
          .order('created_at', { ascending: false })
          .limit(1)
          .single();

        if (latestPool?.id) {
          poolId = latestPool.id;
          await supabaseAdmin.from('rides').update({ pool_id: poolId }).eq('id', ride.id);
        }
      }

      if (!poolId) {
        return errorResponse(res, 'NO_POOL', 'No active pool to invite into', 400);
      }

      const { data: pool, error: poolError } = await supabaseAdmin
        .from('pools')
        .select('id, status, current_passengers, max_passengers')
        .eq('id', poolId)
        .single();

      if (poolError || !pool) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }

      if (!['WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER'].includes(pool.status)) {
        return errorResponse(res, 'POOL_NOT_AVAILABLE', 'Pool is no longer accepting riders', 400);
      }

      if (pool.current_passengers >= pool.max_passengers) {
        return errorResponse(res, 'POOL_FULL', 'Pool is full', 400);
      }

      // Enforce Priyo Sathi visibility rule before sending invite
      const { priyoSathiService } = await import('../services/priyoSathi.service');
      const eligibility = await priyoSathiService.isCompanionEligibleForInvite(
        userId,
        companionId,
        pool.id
      );

      if (!eligibility.eligible) {
        return errorResponse(res, 'NOT_ELIGIBLE', eligibility.reason || 'Companion not eligible for invite', 400);
      }

      const { data: user } = await supabaseAdmin
        .from('users')
        .select('phone, full_name')
        .eq('id', userId)
        .single();

      await notificationService.sendPriyoSathiInviteNotification(
        companionId,
        user?.full_name || user?.phone || 'A friend',
        ride_id,
        poolId || undefined,
        userId
      );

      logger.info(`[PriyoSathi] User ${userId} invited ${companionId} to ride ${ride_id}`);

      successResponse(res, { message: 'Invitation sent to your Priyo Sathi' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get nearby Priyo Sathi companions for pool matching
   * Returns companions that could potentially join a ride based on proximity
   */
  async getNearbyCompanions(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { pickup_lat, pickup_lng, destination_lat, destination_lng } = req.query;

      if (!pickup_lat || !pickup_lng || !destination_lat || !destination_lng) {
        return errorResponse(res, 'MISSING_PARAMS', 'pickup_lat, pickup_lng, destination_lat, destination_lng are required', 400);
      }

      const userPickup = {
        latitude: parseFloat(pickup_lat as string),
        longitude: parseFloat(pickup_lng as string),
      };
      const userDestination = {
        latitude: parseFloat(destination_lat as string),
        longitude: parseFloat(destination_lng as string),
      };

      // Import priyoSathiService here to avoid circular dependency
      const { priyoSathiService } = await import('../services/priyoSathi.service');

      // Store current user's ride intent so they can be discovered by companions
      await priyoSathiService.setUserRideIntent(userId, userPickup, userDestination);

      // Find candidates without creating a ride - preview mode, don't send notifications
      const result = await priyoSathiService.findAndNotifyCompanions(
        userId,
        userPickup,
        userDestination,
        'preview', // placeholder ride_id for preview mode
        undefined,
        false // Don't send notifications in preview mode
      );

      // Check pending invites for each candidate (both directions)
      // Only consider invites for rides that are still active (not cancelled)
      const recentWindow = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const candidateIds = result.candidates.map(c => c.companionId);

      let invitesFromMe: Set<string> = new Set();
      let invitesToMe: Set<string> = new Set();

      if (candidateIds.length > 0) {
        // Invites sent BY the current user TO companions
        const { data: sentInvites } = await supabaseAdmin
          .from('notifications')
          .select('user_id, metadata')
          .in('user_id', candidateIds)
          .eq('type', 'MESSAGE')
          .gte('created_at', recentWindow)
          .not('metadata->ride_id', 'is', null);

        // Invites sent BY companions TO the current user
        const { data: receivedInvites } = await supabaseAdmin
          .from('notifications')
          .select('metadata')
          .eq('user_id', userId)
          .eq('type', 'MESSAGE')
          .gte('created_at', recentWindow)
          .not('metadata->ride_id', 'is', null);

        // Collect all ride IDs from invite notifications to batch-check status
        const allRideIds = new Set<string>();
        for (const inv of (sentInvites || [])) {
          const rideId = (inv.metadata as any)?.ride_id;
          if (rideId) allRideIds.add(rideId);
        }
        for (const inv of (receivedInvites || [])) {
          const rideId = (inv.metadata as any)?.ride_id;
          if (rideId) allRideIds.add(rideId);
        }

        // Batch-check which rides are still active (not cancelled)
        const activeRideIds = new Set<string>();
        if (allRideIds.size > 0) {
          const { data: activeRides } = await supabaseAdmin
            .from('rides')
            .select('id')
            .in('id', Array.from(allRideIds))
            .not('status', 'eq', 'CANCELLED');

          if (activeRides) {
            for (const r of activeRides) activeRideIds.add(r.id);
          }
        }

        if (sentInvites) {
          for (const inv of sentInvites) {
            const rideId = (inv.metadata as any)?.ride_id;
            if ((inv.metadata as any)?.inviter_id === userId && rideId && activeRideIds.has(rideId)) {
              invitesFromMe.add(inv.user_id);
            }
          }
        }

        if (receivedInvites) {
          for (const inv of receivedInvites) {
            const inviterId = (inv.metadata as any)?.inviter_id;
            const rideId = (inv.metadata as any)?.ride_id;
            if (inviterId && candidateIds.includes(inviterId) && rideId && activeRideIds.has(rideId)) {
              invitesToMe.add(inviterId);
            }
          }
        }
      }

      successResponse(res, {
        candidates: result.candidates.map(c => ({
          companion_id: c.companionId,
          name: c.companionName,
          phone: c.companionPhone,
          rating: c.companionRating,
          distance_km: c.distanceFromUser > 0 ? c.distanceFromUser.toFixed(2) : null,
          detour_minutes: c.detourMinutes > 0 ? c.detourMinutes : null,
          is_on_route: c.isOnRoute,
          can_auto_match: c.canAutoMatch,
          match_reason: c.matchReason,
          has_pending_invite_to: invitesFromMe.has(c.companionId),
          has_pending_invite_from: invitesToMe.has(c.companionId),
        })),
        auto_matchable_count: result.candidates.filter(c => c.canAutoMatch).length,
        total_companions: result.candidates.length,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Block a user from being a Priyo Sathi
   */
  async blockCompanion(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { companionId } = req.params;

      // Update existing relationship to BLOCKED or create new blocked entry
      const { data: existing } = await supabaseAdmin
        .from('priyo_sathi')
        .select('id')
        .eq('user_id', userId)
        .eq('companion_id', companionId)
        .single();

      if (existing) {
        await supabaseAdmin
          .from('priyo_sathi')
          .update({ status: 'BLOCKED' })
          .eq('id', existing.id);
      } else {
        await supabaseAdmin
          .from('priyo_sathi')
          .insert({
            user_id: userId,
            companion_id: companionId,
            status: 'BLOCKED',
          });
      }

      // Also remove any reverse relationship
      await supabaseAdmin
        .from('priyo_sathi')
        .delete()
        .eq('user_id', companionId)
        .eq('companion_id', userId);

      successResponse(res, { message: 'User blocked from Priyo Sathi' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get ride invite details - fetch the friend's ride and pool info
   * Used when a user taps on a Priyo Sathi invite notification
   */
  async getRideInviteDetails(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { rideId } = req.params;

      // Fetch the ride details
      const { data: ride, error: rideError } = await supabaseAdmin
        .from('rides')
        .select(`
          id,
          user_id,
          created_at,
          pickup_lat,
          pickup_lng,
          pickup_address,
          dropoff_lat,
          dropoff_lng,
          dropoff_address,
          vehicle_type,
          gender_restriction,
          pool_id,
          status
        `)
        .eq('id', rideId)
        .single();

      if (rideError || !ride) {
        return errorResponse(res, 'RIDE_NOT_FOUND', 'Ride not found or expired', 404);
      }

      // Check if the inviter is a Priyo Sathi of the current user
      const { data: isFriend } = await supabaseAdmin
        .from('priyo_sathi')
        .select('id')
        .or(`and(user_id.eq.${userId},companion_id.eq.${ride.user_id}),and(user_id.eq.${ride.user_id},companion_id.eq.${userId})`)
        .eq('status', 'ACCEPTED')
        .limit(1);

      if (!isFriend || isFriend.length === 0) {
        return errorResponse(res, 'NOT_FRIENDS', 'You are not Priyo Sathi with the inviter', 403);
      }

      // Get the inviter's name
      const { data: inviter } = await supabaseAdmin
        .from('users')
        .select('full_name, phone')
        .eq('id', ride.user_id)
        .single();

      // Get pool details if exists
      let poolInfo = null;
      let poolId = await this.resolveInvitePoolId(userId, rideId, ride);

      if (poolId && !poolInfo) {
        const { data: pool } = await supabaseAdmin
          .from('pools')
          .select('id, status, current_passengers, max_passengers, fare_per_person, destination_address, estimated_duration_minutes:base_duration_minutes, estimated_distance_km:base_distance_km, creator_user_id')
          .eq('id', poolId)
          .single();
        
        if (pool && pool.creator_user_id === ride.user_id) {
          poolInfo = {
            pool_id: pool.id,
            status: pool.status,
            current_passengers: pool.current_passengers,
            max_passengers: pool.max_passengers,
            fare_per_person: pool.fare_per_person,
            destination_address: pool.destination_address,
            estimated_duration_minutes: pool.estimated_duration_minutes,
            estimated_distance_km: pool.estimated_distance_km,
            can_join: ['WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER'].includes(pool.status) && pool.current_passengers < pool.max_passengers,
          };
        } else if (pool && pool.creator_user_id !== ride.user_id) {
          poolId = null;
        }
      }

      if (!poolInfo && ride.created_at) {
        const rideCreatedAt = new Date(ride.created_at).getTime();
        const windowStart = new Date(rideCreatedAt - 5 * 60 * 1000).toISOString();

        const { data: recentPool } = await supabaseAdmin
          .from('pools')
          .select('id, status, current_passengers, max_passengers, fare_per_person, destination_address, estimated_duration_minutes:base_duration_minutes, estimated_distance_km:base_distance_km')
          .eq('creator_user_id', ride.user_id)
          .in('status', ['WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER'])
          .gte('created_at', windowStart)
          .order('created_at', { ascending: false })
          .limit(1)
          .single();

        if (recentPool?.id) {
          await supabaseAdmin.from('rides').update({ pool_id: recentPool.id }).eq('id', ride.id);
          poolInfo = {
            pool_id: recentPool.id,
            status: recentPool.status,
            current_passengers: recentPool.current_passengers,
            max_passengers: recentPool.max_passengers,
            fare_per_person: recentPool.fare_per_person,
            destination_address: recentPool.destination_address,
            estimated_duration_minutes: recentPool.estimated_duration_minutes,
            estimated_distance_km: recentPool.estimated_distance_km,
            can_join: ['WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER'].includes(recentPool.status) && recentPool.current_passengers < recentPool.max_passengers,
          };
        }
      }

      successResponse(res, {
        ride_id: ride.id,
        inviter_name: inviter?.full_name || inviter?.phone || 'Your friend',
        destination: {
          latitude: ride.dropoff_lat,
          longitude: ride.dropoff_lng,
          address: ride.dropoff_address,
        },
        pickup: {
          latitude: ride.pickup_lat,
          longitude: ride.pickup_lng,
          address: ride.pickup_address,
        },
        vehicle_type: ride.vehicle_type,
        gender_restriction: ride.gender_restriction,
        ride_status: ride.status,
        pool: poolInfo,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Accept a ride invite and join the friend's pool
   * Creates a new ride for the accepting user and adds them to the pool
   */
  async acceptRideInvite(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return unauthorizedResponse(res, 'Authentication required');
      }

      const { rideId } = req.params;

      // Coordinates arrive as strings or numbers; anything that isn't a place is refused.
      const parsed = AcceptRideInviteSchema.safeParse(req.body);
      if (!parsed.success) {
        return errorResponse(res, 'VALIDATION_ERROR', 'Pickup and drop-off need valid coordinates', 400, parsed.error.issues);
      }
      const trip = parsed.data;
      const pickup = { latitude: trip.pickup_lat, longitude: trip.pickup_lng };
      const dropoff = { latitude: trip.dropoff_lat, longitude: trip.dropoff_lng };

      // Fetch the friend's ride
      const { data: friendRide, error: rideError } = await supabaseAdmin
        .from('rides')
        .select(`
          id,
          user_id,
          created_at,
          dropoff_lat,
          dropoff_lng,
          dropoff_address,
          vehicle_type,
          gender_restriction,
          pool_id
        `)
        .eq('id', rideId)
        .single();

      if (rideError || !friendRide) {
        return errorResponse(res, 'RIDE_NOT_FOUND', 'Ride not found or expired', 404);
      }

      const poolId = await this.resolveInvitePoolId(userId, rideId, friendRide);

      if (!poolId) {
        return errorResponse(res, 'NO_POOL', 'This ride does not have a pool to join', 400);
      }

      // Verify friendship
      const { data: isFriend } = await supabaseAdmin
        .from('priyo_sathi')
        .select('id')
        .or(`and(user_id.eq.${userId},companion_id.eq.${friendRide.user_id}),and(user_id.eq.${friendRide.user_id},companion_id.eq.${userId})`)
        .eq('status', 'ACCEPTED')
        .limit(1);

      if (!isFriend || isFriend.length === 0) {
        return errorResponse(res, 'NOT_FRIENDS', 'You are not Priyo Sathi with the inviter', 403);
      }

      const candidate = await poolMatchingService.loadCandidate(poolId);
      if (!candidate) {
        return errorResponse(res, 'POOL_NOT_FOUND', 'Pool not found', 404);
      }
      const { pool } = candidate;

      if (pool.creator_user_id !== friendRide.user_id) {
        return errorResponse(res, 'POOL_MISMATCH', 'Invite pool does not match inviter', 400);
      }

      // The same checks as any join. The profile decides a female-only request.
      const genderRestriction = await resolveGenderRestriction(userId, trip.gender_restriction);
      const now = new Date();
      const filtered = await joinFilterRejection(
        candidate,
        { vehicle_type: pool.vehicle_type, gender_restriction: genderRestriction },
        userId,
        now
      );
      if (filtered) {
        return errorResponse(res, filtered.code, filtered.message, 400);
      }

      // The match comes first: a ride is created only for a trip that fits.
      let outcome: PoolMatchOutcome;
      try {
        outcome = await poolMatchingService.matchPool(candidate, { rideId: NEW_RIDER_ID, pickup, dropoff }, { now, google: 'fetch' });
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
            message: 'Your trip does not fit this pool',
            reason: outcome.result.rejectionReason,
          },
          timestamp: new Date().toISOString(),
        });
      }

      // Create a new ride for the accepting user
      const { data: newRide, error: createRideError } = await supabaseAdmin
        .from('rides')
        .insert({
          user_id: userId,
          pickup_lat: pickup.latitude,
          pickup_lng: pickup.longitude,
          pickup_address: trip.pickup_address || 'Pickup Location',
          pickup_h3_index: h3Utils.latLngToH3(pickup, 9),
          dropoff_lat: dropoff.latitude,
          dropoff_lng: dropoff.longitude,
          dropoff_address: trip.dropoff_address || 'Destination',
          dropoff_h3_index: h3Utils.latLngToH3(dropoff, 7),
          vehicle_type: pool.vehicle_type,
          gender_restriction: genderRestriction,
          status: 'CREATING_POOL',
        })
        .select()
        .single();

      if (createRideError) {
        logger.error('[PriyoSathi] Failed to create ride for invite accept:', createRideError);
        throw createRideError;
      }

      // Join with the planned order; the RPC refuses if the pool changed meanwhile.
      const { data: joinResult, error: joinError } = await supabaseAdmin.rpc('atomic_join_pool', {
        p_pool_id: poolId,
        p_user_id: userId,
        p_ride_id: newRide.id,
        p_stop_order: toStoredStops(outcome.result.stopOrder, { [NEW_RIDER_ID]: newRide.id }),
        p_join_window_seconds: SEARCH_TIMING.TOTAL_SECONDS,
      });

      if (joinError) {
        // No ride is left behind without a pool.
        await supabaseAdmin.from('rides').delete().eq('id', newRide.id);
        const rejection = joinRejectionFor(joinError.message);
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
        ...candidate.members.map((member) => ({ userId: member.userId, pickup: member.pickup, dropoff: member.dropoff })),
        { userId, pickup, dropoff },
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

      await supabaseAdmin
        .from('rides')
        .update({
          status: 'MATCHED',
          updated_at: new Date().toISOString(),
        })
        .in('id', [...candidate.members.map((member) => member.rideId), newRide.id]);

      for (const member of candidate.members) {
        if (member.userId !== userId && member.userId !== friendRide.user_id) {
          await notificationService.sendPushNotification(member.userId, {
            title: 'Fare Updated - New Rider Joined!',
            message: `A new rider joined your pool. Your fare is now ৳${farePerPerson} per person.`,
            type: 'POOL_MATCH',
            metadata: { poolId, farePerPerson, newPassengers: joinResult.current_passengers },
          });
        }
      }

      // Handle status transitions and refresh smart route after member joins
      await lookupTimeService.handleMemberJoined(poolId);

      // Notify the friend that their Priyo Sathi joined
      const { data: currentUser } = await supabaseAdmin
        .from('users')
        .select('full_name, phone')
        .eq('id', userId)
        .single();

      await notificationService.sendPushNotification(friendRide.user_id, {
        title: 'Priyo Sathi Joined!',
        message: `${currentUser?.full_name || currentUser?.phone || 'Your friend'} joined your pool!`,
        type: 'POOL_MATCH',
        metadata: { pool_id: poolId, joiner_id: userId },
      });

      logger.info(`[PriyoSathi] User ${userId} accepted ride invite and joined pool ${friendRide.pool_id}`);

      successResponse(res, {
        ride_id: newRide.id,
        pool_id: poolId,
        message: 'Successfully joined your friend\'s pool!',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Notify only ONLINE companions who are within reasonable distance when a user creates a ride.
   * This fixes the issue where offline users were receiving notifications.
   */
  async notifyCompanionsOnRideSearch(userId: string, rideId: string): Promise<number> {
    try {
      // Get user's ride details to check proximity
      const { data: userRide } = await supabaseAdmin
        .from('rides')
        .select('pickup_lat, pickup_lng, dropoff_lat, dropoff_lng')
        .eq('id', rideId)
        .single();

      if (!userRide) {
        logger.warn(`[PriyoSathi] Cannot notify companions - ride ${rideId} not found`);
        return 0;
      }

      const { data: companions } = await supabaseAdmin
        .from('priyo_sathi')
        .select('companion_id')
        .eq('user_id', userId)
        .eq('status', 'ACCEPTED');

      if (!companions || companions.length === 0) {
        return 0;
      }

      const { data: user } = await supabaseAdmin
        .from('users')
        .select('phone, full_name')
        .eq('id', userId)
        .single();

      let notifiedCount = 0;

      for (const c of companions) {
        // Check if companion has an active ride (meaning they are ONLINE and looking for a ride)
        const { data: companionRide } = await supabaseAdmin
          .from('rides')
          .select('pickup_lat, pickup_lng')
          .eq('user_id', c.companion_id)
          .in('status', ['CREATING_POOL', 'PENDING', 'MATCHED', 'WAITING_FOR_DRIVER'])
          .order('created_at', { ascending: false })
          .limit(1)
          .single();

        // Skip if companion is OFFLINE (no active ride)
        if (!companionRide?.pickup_lat || !companionRide?.pickup_lng) {
          logger.debug(`[PriyoSathi] Skipping notification to ${c.companion_id} - user is offline`);
          continue;
        }

        // Calculate distance between users (only notify if within 10km)
        const { calculateDistance } = await import('../utils/helper');
        const distance = calculateDistance(
          userRide.pickup_lat,
          userRide.pickup_lng,
          companionRide.pickup_lat,
          companionRide.pickup_lng
        );

        if (distance > 10) {
          logger.debug(`[PriyoSathi] Skipping notification to ${c.companion_id} - too far (${distance.toFixed(2)}km)`);
          continue;
        }

        // User is online and within 10km - send notification
        await notificationService.sendPriyoSathiInviteNotification(
          c.companion_id,
          user?.full_name || user?.phone || 'Your Priyo Sathi',
          rideId,
          undefined,
          userId
        );
        notifiedCount++;
        logger.info(`[PriyoSathi] Notified companion ${c.companion_id} (${distance.toFixed(2)}km away)`);
      }

      logger.info(`[PriyoSathi] Notified ${notifiedCount} of ${companions.length} companions for ride ${rideId}`);
      return notifiedCount;
    } catch (error) {
      logger.error('[PriyoSathi] Failed to notify companions:', error);
      return 0;
    }
  }
}

export const priyoSathiController = new PriyoSathiController();
