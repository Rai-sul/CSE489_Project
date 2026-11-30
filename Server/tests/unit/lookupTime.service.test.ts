import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  notifications: {
    sendPoolCancelledNotification: vi.fn().mockResolvedValue(undefined),
    sendPoolReadyNotification: vi.fn().mockResolvedValue(undefined),
    notifyNearbyDrivers: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../src/config/supabase', async () => {
  const { fakeSupabase } = await import('./helpers/fakeSupabase');
  return { supabase: fakeSupabase.client, supabaseAdmin: fakeSupabase.client };
});

vi.mock('../../src/services/notification.service', () => ({ notificationService: h.notifications }));

vi.mock('../../src/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { LookupTimeService, SEARCH_TIMING } from '../../src/services/lookupTime.service';
import { fakeSupabase as db } from './helpers/fakeSupabase';

const NOW = new Date('2026-09-25T06:00:00.000Z');
const secondsAgo = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();

/** An instant pool still gathering riders, with its members. */
function openPool(id: string, createdSecondsAgo: number, riders: number) {
  const members = Array.from({ length: riders }, (_, i) => ({
    pool_id: id,
    user_id: `${id}-user-${i}`,
    ride_id: `${id}-ride-${i}`,
    left_at: null,
  }));
  db.tables.pools = [
    ...(db.tables.pools ?? []),
    {
      id,
      status: 'WAITING_FOR_RIDERS',
      is_advance: false,
      deleted_at: null,
      current_passengers: riders,
      max_passengers: 3,
      creator_user_id: members[0].user_id,
      created_at: secondsAgo(createdSecondsAgo),
      destination_h3_index: '873cf1765ffffff',
      pickup_h3_index: '893cf10eb03ffff',
    },
  ];
  db.tables.pool_members = [...(db.tables.pool_members ?? []), ...members];
}

const statusWrites = () =>
  db.writesTo('pools', 'update').map((w) => ({ id: w.filters[0]?.args[1], status: (w.values as any).status }));

describe('LookupTimeService', () => {
  let service: LookupTimeService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    db.reset();
    vi.clearAllMocks();
    service = new LookupTimeService();
  });

  afterEach(() => {
    service.clearAllTimers();
    vi.useRealTimers();
  });

  describe('startLookupTimer', () => {
    it('should start a timer for a pool', () => {
      const poolId = 'test-pool-1';

      service.startLookupTimer(poolId);

      expect(service.getActiveTimersCount()).toBe(1);
      expect(service.getTimerInfo(poolId)).not.toBeNull();
    });

    it('should not create duplicate timers for same pool', () => {
      const poolId = 'test-pool-1';

      service.startLookupTimer(poolId);
      service.startLookupTimer(poolId);

      expect(service.getActiveTimersCount()).toBe(1);
    });

    it('should start in the initial phase with the full window remaining', () => {
      const poolId = 'test-pool-1';

      service.startLookupTimer(poolId);

      const timerInfo = service.getTimerInfo(poolId);
      expect(timerInfo).not.toBeNull();
      expect(timerInfo!.phase).toBe('INITIAL');
      expect(timerInfo!.remainingSeconds).toBe(SEARCH_TIMING.INITIAL_SECONDS);
      expect(timerInfo!.totalSeconds).toBe(SEARCH_TIMING.TOTAL_SECONDS);
    });

    it('arms only the time left for a pool created earlier', () => {
      service.startLookupTimer('pool-1', new Date(secondsAgo(10)));

      expect(service.getTimerInfo('pool-1')?.remainingSeconds).toBe(20);
    });

    it('never widens the search area when the first phase ends', async () => {
      openPool('pool-1', 0, 1);
      service.startLookupTimer('pool-1');

      await vi.advanceTimersByTimeAsync(SEARCH_TIMING.INITIAL_SECONDS * 1000);

      const writes = db.writesTo('pools', 'update').map((w) => w.values as Record<string, unknown>);
      expect(writes.some((values) => 'extended_search_h3' in values || 'extended_pickup_h3' in values)).toBe(false);
      expect(service.getTimerInfo('pool-1')?.phase).toBe('EXTENDED');
    });
  });

  describe('recoverTimers', () => {
    it('cancels a pool whose window closed while the server was down, with only its creator', async () => {
      openPool('pool-lonely', 60, 1);

      const handled = await service.recoverTimers();

      expect(handled).toBe(1);
      expect(statusWrites()).toContainEqual({ id: 'pool-lonely', status: 'CANCELLED' });
      expect(h.notifications.sendPoolCancelledNotification).toHaveBeenCalledWith('pool-lonely-user-0', 'pool-lonely', expect.any(String));
    });

    it('hands a pool whose window closed with two riders to the drivers', async () => {
      openPool('pool-pair', 60, 2);

      await service.recoverTimers();

      expect(statusWrites()).toContainEqual({ id: 'pool-pair', status: 'WAITING_FOR_DRIVER' });
      expect(h.notifications.notifyNearbyDrivers).toHaveBeenCalledWith('pool-pair', expect.anything());
    });

    // Stuck since some old restart: nobody is waiting on it any more, so it is
    // closed without notifying riders or offering it to drivers.
    it('cancels a pool stuck for days quietly, whatever its riders', async () => {
      openPool('pool-ancient', 2 * 24 * 60 * 60, 2);

      await service.recoverTimers();

      expect(statusWrites()).toContainEqual({ id: 'pool-ancient', status: 'CANCELLED' });
      expect(h.notifications.notifyNearbyDrivers).not.toHaveBeenCalled();
      expect(h.notifications.sendPoolCancelledNotification).not.toHaveBeenCalled();
    });

    it('re-arms a live pool for the time it has left', async () => {
      openPool('pool-live', 10, 1);

      const handled = await service.recoverTimers();

      expect(handled).toBe(1);
      expect(service.getTimerInfo('pool-live')?.remainingSeconds).toBe(20);
      expect(statusWrites()).toEqual([]);
    });
  });

  describe('cancelLookupTimer', () => {
    it('should cancel an existing timer', () => {
      const poolId = 'test-pool-1';

      service.startLookupTimer(poolId);
      const result = service.cancelLookupTimer(poolId);

      expect(result).toBe(true);
      expect(service.getActiveTimersCount()).toBe(0);
    });

    it('should return false for non-existent timer', () => {
      const result = service.cancelLookupTimer('non-existent');

      expect(result).toBe(false);
    });
  });

  describe('getTimerInfo', () => {
    it('should count down while the initial phase is running', () => {
      const poolId = 'test-pool-1';

      service.startLookupTimer(poolId);
      vi.advanceTimersByTime(10000);

      const timerInfo = service.getTimerInfo(poolId);
      expect(timerInfo).not.toBeNull();
      expect(timerInfo!.remainingSeconds).toBe(SEARCH_TIMING.INITIAL_SECONDS - 10);
    });

    it('should return null for non-existent timer', () => {
      expect(service.getTimerInfo('non-existent')).toBeNull();
    });
  });

  describe('clearAllTimers', () => {
    it('should clear all active timers', () => {
      service.startLookupTimer('pool-1');
      service.startLookupTimer('pool-2');
      service.startLookupTimer('pool-3');

      expect(service.getActiveTimersCount()).toBe(3);

      service.clearAllTimers();

      expect(service.getActiveTimersCount()).toBe(0);
    });
  });
});
