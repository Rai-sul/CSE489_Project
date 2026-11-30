import { describe, expect, it } from 'vitest';
import { MapsQuota } from '../../src/services/mapsQuota.service';

function quotaAt(clock: { now: Date }, perUser: number, total: number) {
  return new MapsQuota(() => ({ perUser, total }), () => clock.now);
}

describe('MapsQuota (daily Google calls)', () => {
  it('stops a user at their daily cap', () => {
    const clock = { now: new Date('2026-09-24T10:00:00Z') };
    const quota = quotaAt(clock, 2, 100);

    expect(quota.tryConsume('user-a')).toBe(true);
    expect(quota.tryConsume('user-a')).toBe(true);
    expect(quota.tryConsume('user-a')).toBe(false);

    expect(quota.tryConsume('user-b')).toBe(true);
  });

  it('stops everyone once the total daily cap is used', () => {
    const clock = { now: new Date('2026-09-24T10:00:00Z') };
    const quota = quotaAt(clock, 10, 3);

    expect(quota.tryConsume('user-a')).toBe(true);
    expect(quota.tryConsume('user-b')).toBe(true);
    expect(quota.tryConsume('user-c')).toBe(true);
    expect(quota.tryConsume('user-d')).toBe(false);
  });

  it('starts counting again on the next day', () => {
    const clock = { now: new Date('2026-09-24T23:59:00Z') };
    const quota = quotaAt(clock, 1, 1);
    expect(quota.tryConsume('user-a')).toBe(true);
    expect(quota.tryConsume('user-a')).toBe(false);

    clock.now = new Date('2026-09-25T00:01:00Z');

    expect(quota.tryConsume('user-a')).toBe(true);
  });
});
