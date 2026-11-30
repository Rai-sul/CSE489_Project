import { config } from '../config/env';

interface QuotaLimits {
  perUser: number;
  total: number;
}

/**
 * Daily budget of paid Google calls (place search and address lookup), per
 * user and in total. Counts live in this process: they restart at 00:00 UTC
 * or with the server, and each server instance keeps its own.
 */
export class MapsQuota {
  private day = '';
  private total = 0;
  private readonly perUser = new Map<string, number>();

  constructor(
    private readonly limits: () => QuotaLimits = () => ({
      perUser: config.maps.dailyGoogleCallsPerUser,
      total: config.maps.dailyGoogleCallsTotal,
    }),
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Reserve one Google call for this user; false once either cap is used up. */
  tryConsume(userId: string): boolean {
    this.startNewDayIfNeeded();
    const { perUser, total } = this.limits();
    const used = this.perUser.get(userId) ?? 0;
    if (this.total >= total || used >= perUser) return false;

    this.total += 1;
    this.perUser.set(userId, used + 1);
    return true;
  }

  private startNewDayIfNeeded(): void {
    const today = this.now().toISOString().slice(0, 10);
    if (today === this.day) return;
    this.day = today;
    this.total = 0;
    this.perUser.clear();
  }
}

export const mapsQuota = new MapsQuota();
