/**
 * OSRM table client: road durations and distances between a pool's stops.
 *
 * One /table request per candidate pool (at most 8 points). The table is
 * directed - one-way streets make A→B differ from B→A - so a cell is only
 * ever used in its own direction. Every point is sent with approach=curb, so
 * the car reaches and leaves each stop with the stop on the rider's side of
 * the road; this also removes the free U-turn that chaining cells would
 * otherwise allow at every stop. Pins are sent exactly as the rider set them:
 * OSRM works out the side of the road from where the pin sits.
 *
 * fallback_speed is never sent: it fills "no route" cells with straight-line
 * guesses, and a null cell must stay a "no road route" answer.
 *
 * OSRM durations are free-flow; the Google traffic check handles rush hour.
 */
import { config } from '../config/env';
import type { OsrmConfig } from '../config/matching';
import { LegTable, Location, VehicleType } from '../types';
import { unifiedCacheService } from './unifiedCache.service';
import { logger } from '../utils/logger';

// A table only changes when the road data does, and the dataset version is
// part of the key, so it is safe to keep for a long time.
const CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const RETRY_DELAY_MS = 250;
const MAX_POINTS = 10;

/** OSRM is down or refused the request. Search shows no matches; join refuses. */
export class OsrmUnavailableError extends Error {
  readonly code = 'ROUTING_UNAVAILABLE';

  constructor(message = 'Road routing is unavailable') {
    super(message);
    this.name = 'OsrmUnavailableError';
  }
}

/** No road a car can stop on within the snap radius of one of the points. */
export class OsrmNoSegmentError extends Error {
  readonly code = 'NO_SEGMENT';

  constructor(message: string, readonly coordinateIndex: number | null) {
    super(message);
    this.name = 'OsrmNoSegmentError';
  }
}

/** A failure worth one more try: timeout, network error, 5xx or 429. */
class TransientOsrmError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isValidPoint = (point: Location): boolean =>
  Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
  && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180;

export class OsrmService {
  // Next moment a request may start: the demo server allows 1 request/s.
  private nextSlotAt = 0;

  constructor(private readonly cfg: OsrmConfig = config.osrm) {}

  async getTable(points: Location[], vehicleType: VehicleType): Promise<LegTable> {
    if (points.length < 2 || points.length > MAX_POINTS || !points.every(isValidPoint)) {
      throw new Error(`OSRM table needs 2-${MAX_POINTS} valid points`);
    }

    const profile = vehicleType === 'CNG' ? 'CNG' : 'CAR';
    const baseUrl = profile === 'CNG' ? this.cfg.cngUrl : this.cfg.carUrl;
    const { approach, snapRadiusMeters, datasetVersion } = this.cfg;

    // About 1 m of rounding, in request order: the table is directed.
    const cacheKey = [
      'osrm:table:v1',
      profile,
      datasetVersion,
      approach,
      snapRadiusMeters,
      points.map((p) => `${p.longitude.toFixed(5)},${p.latitude.toFixed(5)}`).join(';'),
    ].join(':');
    const cached = await unifiedCacheService.get<LegTable>(cacheKey);
    if (cached) return cached;

    const repeat = (value: string | number) => points.map(() => value).join(';');
    const url = `${baseUrl}/table/v1/driving/${points.map((p) => `${p.longitude.toFixed(6)},${p.latitude.toFixed(6)}`).join(';')}`
      + `?annotations=duration,distance&approaches=${repeat(approach)}&radiuses=${repeat(snapRadiusMeters)}&generate_hints=false`;

    const table = await this.fetchWithRetry(url);
    await unifiedCacheService.set(cacheKey, table, CACHE_TTL_SECONDS);
    return table;
  }

  private async fetchWithRetry(url: string): Promise<LegTable> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(RETRY_DELAY_MS);
      try {
        return await this.fetchOnce(url);
      } catch (error) {
        if (!(error instanceof TransientOsrmError)) throw error;
        lastError = error;
      }
    }
    logger.warn(`[OSRM] Table request failed twice: ${lastError?.message}`);
    throw new OsrmUnavailableError();
  }

  private async fetchOnce(url: string): Promise<LegTable> {
    await this.waitForSlot();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
    let status: number;
    let body: any;
    try {
      const response = await fetch(url, { signal: controller.signal });
      status = response.status;
      body = await response.json().catch(() => null);
    } catch (error) {
      throw new TransientOsrmError(`request failed: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }

    if (status >= 500 || status === 429) {
      throw new TransientOsrmError(`HTTP ${status}`);
    }
    if (body?.code === 'Ok' && Array.isArray(body.durations) && Array.isArray(body.distances)) {
      return { durations: body.durations, distances: body.distances };
    }
    if (body?.code === 'NoSegment') {
      const match = /coordinate (\d+)/.exec(String(body.message ?? ''));
      throw new OsrmNoSegmentError(String(body.message ?? 'No road near a point'), match ? Number(match[1]) : null);
    }

    logger.error(`[OSRM] Table request refused: ${body?.code ?? `HTTP ${status}`} ${body?.message ?? ''}`.trim());
    throw new OsrmUnavailableError(`OSRM answered ${body?.code ?? `HTTP ${status}`}`);
  }

  private async waitForSlot(): Promise<void> {
    if (this.cfg.minIntervalMs <= 0) return;
    const now = Date.now();
    const slot = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = slot + this.cfg.minIntervalMs;
    if (slot > now) await sleep(slot - now);
  }
}

export const osrmService = new OsrmService();

if (config.osrm.cngUrl === config.osrm.carUrl) {
  logger.warn('[OSRM] OSRM_CNG_URL is not set: CNG trips use the car profile, which may route over the elevated expressway');
}
