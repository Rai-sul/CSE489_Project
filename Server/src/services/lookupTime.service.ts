import { supabaseAdmin } from '../config/supabase';
import { PoolStatus, RideStatus } from '../types';
import { notificationService } from './notification.service';
import { logger } from '../utils/logger';
import { config } from '../config/env';

// Timer configuration - single source of truth
const INITIAL_SEARCH_MS = 30000; // 30 seconds initial search
const EXTENDED_SEARCH_MS = 10000; // 10 seconds extended search
const TOTAL_SEARCH_MS = INITIAL_SEARCH_MS + EXTENDED_SEARCH_MS; // 40 seconds total
const MIN_PASSENGERS_TO_START = 2;
// A window that closed longer ago than this was lost to an older restart, not
// this one: startup closes such pools quietly.
const STALE_POOL_MS = 10 * 60 * 1000;

// Export constants for client to use via API
export const SEARCH_TIMING = {
  INITIAL_SECONDS: INITIAL_SEARCH_MS / 1000,
  EXTENDED_SECONDS: EXTENDED_SEARCH_MS / 1000,
  TOTAL_SECONDS: TOTAL_SEARCH_MS / 1000,
};

type SearchPhase = 'INITIAL' | 'EXTENDED' | 'EXPIRED';

interface LookupTimer {
  poolId: string;
  initialTimeoutId: NodeJS.Timeout;
  extendedTimeoutId?: NodeJS.Timeout;
  createdAt: Date;
  initialExpiresAt: Date;
  totalExpiresAt: Date;
  phase: SearchPhase;
}

export class LookupTimeService {
  private timers: Map<string, LookupTimer> = new Map();

  /**
   * Start the two-phase lookup timer for a pool
   * Phase 1: Initial search (30 seconds)
   * Phase 2: Extended search (10 seconds)
   * After both phases, pool is either transitioned or cancelled.
   * Both phases count from the pool's creation, so a timer re-armed after a
   * restart gets only the time the pool has left.
   */
  startLookupTimer(poolId: string, createdAt: Date = new Date()): void {
    if (this.timers.has(poolId)) {
      logger.info(`[LookupTime] Timer already exists for pool ${poolId}, skipping`);
      return;
    }

    const initialExpiresAt = new Date(createdAt.getTime() + INITIAL_SEARCH_MS);
    const totalExpiresAt = new Date(createdAt.getTime() + TOTAL_SEARCH_MS);

    // Phase 1: Initial search timer
    const initialTimeoutId = setTimeout(async () => {
      await this.handleInitialPhaseComplete(poolId);
    }, Math.max(0, initialExpiresAt.getTime() - Date.now()));

    this.timers.set(poolId, {
      poolId,
      initialTimeoutId,
      createdAt,
      initialExpiresAt,
      totalExpiresAt,
      phase: 'INITIAL',
    });

    logger.info(`[LookupTime] Started 2-phase timer for pool ${poolId}: initial=${initialExpiresAt.toISOString()}, total=${totalExpiresAt.toISOString()}`);
  }

  /**
   * Handle completion of initial 30-second search phase
   * Automatically transitions to extended search phase
   */
  private async handleInitialPhaseComplete(poolId: string): Promise<void> {
    const timer = this.timers.get(poolId);
    if (!timer) {
      logger.warn(`[LookupTime] No timer found for pool ${poolId} in initial phase handler`);
      return;
    }

    try {
      const { data: pool, error: poolError } = await supabaseAdmin
        .from('pools')
        .select('id, status, current_passengers, max_passengers, creator_user_id')
        .eq('id', poolId)
        .single();

      if (poolError || !pool) {
        logger.error(`[LookupTime] Pool ${poolId} not found for initial phase handling`);
        this.timers.delete(poolId);
        return;
      }

      // If pool is no longer waiting for riders, stop the timer
      if (pool.status !== 'WAITING_FOR_RIDERS') {
        logger.info(`[LookupTime] Pool ${poolId} status is ${pool.status}, stopping timer`);
        this.timers.delete(poolId);
        return;
      }

      // If pool already has enough passengers, transition immediately
      if (pool.current_passengers >= MIN_PASSENGERS_TO_START) {
        logger.info(`[LookupTime] Pool ${poolId} has ${pool.current_passengers} passengers, transitioning to WAITING_FOR_DRIVER`);
        await this.transitionToWaitingForDriver(poolId);
        this.timers.delete(poolId);
        return;
      }

      // Phase 2: the search runs on. Matching already finds riders along every
      // member's trip, so the search area never needs widening.
      logger.info(`[LookupTime] Pool ${poolId} entering extended search phase`);
      timer.phase = 'EXTENDED';

      timer.extendedTimeoutId = setTimeout(async () => {
        await this.handleExtendedPhaseComplete(poolId);
      }, Math.max(0, timer.totalExpiresAt.getTime() - Date.now()));

      this.timers.set(poolId, timer);

    } catch (error) {
      logger.error(`[LookupTime] Error handling initial phase for pool ${poolId}:`, error);
      this.timers.delete(poolId);
    }
  }

  /**
   * Handle completion of extended 10-second search phase
   * Either transitions pool or cancels it
   */
  private async handleExtendedPhaseComplete(poolId: string): Promise<void> {
    this.timers.delete(poolId);

    try {
      const { data: pool, error: poolError } = await supabaseAdmin
        .from('pools')
        .select('id, status, current_passengers, max_passengers, creator_user_id')
        .eq('id', poolId)
        .single();

      if (poolError || !pool) {
        logger.error(`[LookupTime] Pool ${poolId} not found for extended phase handling`);
        return;
      }

      if (pool.status !== 'WAITING_FOR_RIDERS') {
        logger.info(`[LookupTime] Pool ${poolId} status is ${pool.status}, not processing timeout`);
        return;
      }

      if (pool.current_passengers >= MIN_PASSENGERS_TO_START) {
        // Pool has enough passengers, transition to waiting for driver
        await this.transitionToWaitingForDriver(poolId);
      } else {
        // Pool doesn't have enough passengers - cancel the pool
        logger.info(`[LookupTime] Pool ${poolId} has only ${pool.current_passengers} passenger(s) after extended search, cancelling`);
        await this.cancelPool(poolId, pool.creator_user_id);
      }
    } catch (error) {
      logger.error(`[LookupTime] Error handling extended phase for pool ${poolId}:`, error);
    }
  }

  cancelLookupTimer(poolId: string): boolean {
    const timer = this.timers.get(poolId);
    if (!timer) {
      return false;
    }

    clearTimeout(timer.initialTimeoutId);
    if (timer.extendedTimeoutId) {
      clearTimeout(timer.extendedTimeoutId);
    }
    this.timers.delete(poolId);
    logger.info(`[LookupTime] Cancelled timer for pool ${poolId}`);
    return true;
  }

  /**
   * Handle a member joining a pool: once it has enough passengers, stop the
   * search and hand it to the drivers at once.
   */
  async handleMemberJoined(poolId: string): Promise<void> {
    try {
      const { data: pool, error: poolError } = await supabaseAdmin
        .from('pools')
        .select('id, status, current_passengers')
        .eq('id', poolId)
        .single();

      if (poolError || !pool) {
        logger.warn(`[LookupTime] Pool ${poolId} not found for member join handling`);
        return;
      }

      // If pool is still searching and has enough passengers, transition now
      if (pool.status === 'WAITING_FOR_RIDERS' && pool.current_passengers >= MIN_PASSENGERS_TO_START) {
        this.cancelLookupTimer(poolId);
        await this.transitionToWaitingForDriver(poolId);
      }
    } catch (error) {
      logger.warn(`[LookupTime] Failed to handle member join for pool ${poolId}:`, error);
    }
  }

  private async cancelPool(poolId: string, creatorUserId: string, { notify = true }: { notify?: boolean } = {}): Promise<void> {
    logger.info(`[LookupTime] Cancelling pool ${poolId} due to insufficient passengers`);

    const { data: members } = await supabaseAdmin
      .from('pool_members')
      .select('user_id, ride_id')
      .eq('pool_id', poolId);

    await supabaseAdmin
      .from('pools')
      .update({
        status: 'CANCELLED' as PoolStatus,
        updated_at: new Date().toISOString(),
      })
      .eq('id', poolId);

    if (members && members.length > 0) {
      const rideIds = members.map((m) => m.ride_id);
      await supabaseAdmin
        .from('rides')
        .update({
          status: 'CANCELLED' as RideStatus,
          cancelled_reason: 'Pool lookup time expired with insufficient passengers',
          pool_id: null,
          updated_at: new Date().toISOString(),
        })
        .in('id', rideIds);

      for (const member of notify ? members : []) {
        await notificationService.sendPoolCancelledNotification(
          member.user_id,
          poolId,
          'Not enough passengers joined within the lookup time'
        );
      }
    }

    logger.info(`[LookupTime] Pool ${poolId} cancelled, ${notify ? members?.length || 0 : 0} riders notified`);
  }

  private async transitionToWaitingForDriver(poolId: string): Promise<void> {
    logger.info(`[LookupTime] Transitioning pool ${poolId} to WAITING_FOR_DRIVER`);

    await supabaseAdmin
      .from('pools')
      .update({
        status: 'WAITING_FOR_DRIVER' as PoolStatus,
        updated_at: new Date().toISOString(),
      })
      .eq('id', poolId);

    const { data: members } = await supabaseAdmin
      .from('pool_members')
      .select('user_id, ride_id')
      .eq('pool_id', poolId);

    // The pool is confirmed, so every ride in it is now waiting on a driver.
    await supabaseAdmin
      .from('rides')
      .update({
        status: 'WAITING_FOR_DRIVER' as RideStatus,
        updated_at: new Date().toISOString(),
      })
      .eq('pool_id', poolId);

    if (members) {
      for (const member of members) {
        await notificationService.sendPoolReadyNotification(
          member.user_id,
          poolId,
          'Pool is ready! Searching for a driver...'
        );
      }
    }

    const { data: fullPool } = await supabaseAdmin
      .from('pools')
      .select('pickup_lat, pickup_lng, pickup_address, destination_lat, destination_lng, destination_address, vehicle_type, fare_per_person, current_passengers')
      .eq('id', poolId)
      .single();

    if (fullPool) {
      await notificationService.notifyNearbyDrivers(poolId, fullPool);
    }

    logger.info(`[LookupTime] Pool ${poolId} transitioned, ${members?.length || 0} riders notified`);
  }

  /**
   * Get timer info for a pool - used by API to send to client
   */
  getTimerInfo(poolId: string): {
    remainingSeconds: number;
    phase: SearchPhase;
    initialSeconds: number;
    extendedSeconds: number;
    totalSeconds: number;
  } | null {
    const timer = this.timers.get(poolId);
    if (!timer) {
      return null;
    }

    const now = Date.now();
    let remainingMs: number;

    if (timer.phase === 'INITIAL') {
      remainingMs = timer.initialExpiresAt.getTime() - now;
    } else {
      remainingMs = timer.totalExpiresAt.getTime() - now;
    }

    return {
      remainingSeconds: Math.max(0, Math.ceil(remainingMs / 1000)),
      phase: timer.phase,
      initialSeconds: SEARCH_TIMING.INITIAL_SECONDS,
      extendedSeconds: SEARCH_TIMING.EXTENDED_SECONDS,
      totalSeconds: SEARCH_TIMING.TOTAL_SECONDS,
    };
  }

  /**
   * Calculate timer info from pool creation time (for pools where timer may not be in memory)
   * This is useful when server restarts or for displaying on client
   */
  calculateTimerFromCreatedAt(createdAt: Date | string): {
    elapsedSeconds: number;
    remainingSeconds: number;
    phase: SearchPhase;
    isExpired: boolean;
    initialSeconds: number;
    extendedSeconds: number;
    totalSeconds: number;
  } {
    const createdAtMs = new Date(createdAt).getTime();
    const elapsedMs = Date.now() - createdAtMs;
    const elapsedSeconds = elapsedMs / 1000;

    let phase: SearchPhase;
    let remainingSeconds: number;
    let isExpired = false;

    if (elapsedSeconds < SEARCH_TIMING.INITIAL_SECONDS) {
      phase = 'INITIAL';
      remainingSeconds = SEARCH_TIMING.INITIAL_SECONDS - elapsedSeconds;
    } else if (elapsedSeconds < SEARCH_TIMING.TOTAL_SECONDS) {
      phase = 'EXTENDED';
      remainingSeconds = SEARCH_TIMING.TOTAL_SECONDS - elapsedSeconds;
    } else {
      phase = 'EXPIRED';
      remainingSeconds = 0;
      isExpired = true;
    }

    return {
      elapsedSeconds: Math.floor(elapsedSeconds),
      remainingSeconds: Math.max(0, Math.ceil(remainingSeconds)),
      phase,
      isExpired,
      initialSeconds: SEARCH_TIMING.INITIAL_SECONDS,
      extendedSeconds: SEARCH_TIMING.EXTENDED_SECONDS,
      totalSeconds: SEARCH_TIMING.TOTAL_SECONDS,
    };
  }

  /**
   * Timers live in memory, so a restart loses them. Called once on startup:
   * instant pools still gathering riders whose window closed meanwhile are
   * resolved as their timer would have (handed to drivers, or cancelled), and
   * the rest are re-armed for the time they have left. Returns how many pools
   * it took care of.
   */
  async recoverTimers(): Promise<number> {
    const { data: pools, error } = await supabaseAdmin
      .from('pools')
      .select('id, current_passengers, creator_user_id, created_at')
      .eq('status', 'WAITING_FOR_RIDERS')
      .eq('is_advance', false)
      .is('deleted_at', null);

    if (error) {
      logger.error('[LookupTime] Could not load pools to recover their timers:', error);
      return 0;
    }

    let handled = 0;
    for (const pool of pools || []) {
      try {
        const createdAt = new Date(pool.created_at);
        const age = Date.now() - createdAt.getTime();
        if (age < TOTAL_SEARCH_MS) {
          this.startLookupTimer(pool.id, createdAt);
        } else if (age > TOTAL_SEARCH_MS + STALE_POOL_MS) {
          // Stranded by an older restart: its riders have long moved on, so it
          // is closed without notifying them or offering it to drivers.
          await this.cancelPool(pool.id, pool.creator_user_id, { notify: false });
        } else if (pool.current_passengers >= MIN_PASSENGERS_TO_START) {
          await this.transitionToWaitingForDriver(pool.id);
        } else {
          await this.cancelPool(pool.id, pool.creator_user_id);
        }
        handled += 1;
      } catch (poolError) {
        logger.error(`[LookupTime] Could not recover the timer of pool ${pool.id}:`, poolError);
      }
    }

    logger.info(`[LookupTime] Recovered ${handled} pool timer(s) after startup`);
    return handled;
  }

  getActiveTimersCount(): number {
    return this.timers.size;
  }

  clearAllTimers(): void {
    for (const [poolId, timer] of this.timers) {
      clearTimeout(timer.initialTimeoutId);
      if (timer.extendedTimeoutId) {
        clearTimeout(timer.extendedTimeoutId);
      }
      logger.info(`[LookupTime] Cleared timer for pool ${poolId}`);
    }
    this.timers.clear();
  }
}

export const lookupTimeService = new LookupTimeService();
