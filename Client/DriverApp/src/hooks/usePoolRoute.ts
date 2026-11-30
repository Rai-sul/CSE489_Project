import { useCallback, useEffect, useState } from 'react';
import { driverService } from '../services/driver.service';
import type { StoredRoute } from '../types';

// Pool states with a trip to drive: accepted, or under way.
const ROUTE_STATUSES = ['READY_TO_START', 'STARTED', 'WAITING_FOR_DRIVER'];

// The stop list is the only way to drive the trip: after a failed load, ask
// again this often while the screen is open.
const RETRY_MS = 10_000;

/**
 * The pool's stored stop order for the trip screen: numbered stops, which
 * are done, and the road totals. There is no route line - the Google Maps app
 * drives - so a driver move is never a reason to ask again. A new status, a
 * pool change (updated_at), refresh() after a stop action, or a failed load is.
 */
export function usePoolRoute(poolId: string, poolStatus: string, poolUpdatedAt?: string | null) {
  const [route, setRoute] = useState<StoredRoute | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const active = !!poolId && ROUTE_STATUSES.includes(poolStatus);

  useEffect(() => {
    if (!active) {
      setRoute(null);
      setError(null);
      return;
    }

    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    driverService
      .getPoolRoute(poolId)
      .then((response) => {
        if (cancelled) return;
        if (!response.success || !response.data) throw new Error(response.message || 'Could not load the stops');
        setRoute(response.data);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.warn('[usePoolRoute] Could not load the stops:', err);
        setError(err instanceof Error ? err.message : 'Could not load the stops');
        retry = setTimeout(() => setRefreshTick((tick) => tick + 1), RETRY_MS);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
    };
  }, [active, poolId, poolStatus, poolUpdatedAt, refreshTick]);

  const refresh = useCallback(() => setRefreshTick((tick) => tick + 1), []);

  return { route, loading, error, refresh };
}
