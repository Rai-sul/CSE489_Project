import { useEffect, useState } from 'react';
import { poolService } from '../services/pool.service';
import type { StoredRoute } from '../types';

// Pool states with a trip to show: a driver is being found, coming, or driving.
const ROUTE_STATUSES = ['WAITING_FOR_DRIVER', 'READY_TO_START', 'STARTED'];

interface UseCombinedRouteArgs {
  poolId?: string;
  poolStatus: string;
  /** Changes whenever a stop is done or a rider joins or leaves. */
  poolUpdatedAt?: string | null;
}

/**
 * The pool's stored stop order for the rider's trip screen: the numbered
 * stops, which are done, and the road totals. There is no route line - the
 * Google Maps app drives - so a driver move is never a reason to ask again;
 * only a new status or a pool change (updated_at) is.
 */
export function useCombinedRoute({ poolId, poolStatus, poolUpdatedAt }: UseCombinedRouteArgs) {
  const [route, setRoute] = useState<StoredRoute | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = !!poolId && ROUTE_STATUSES.includes(poolStatus);

  useEffect(() => {
    if (!active || !poolId) {
      setRoute(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    poolService
      .getPoolRoute(poolId)
      .then((response) => {
        if (cancelled) return;
        if (response.success && response.data) {
          setRoute(response.data);
        } else {
          const failure = response.error;
          setError(typeof failure === 'string' ? failure : failure?.message ?? 'Could not load the stops');
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the stops');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [active, poolId, poolStatus, poolUpdatedAt]);

  return { route, loading, error };
}
