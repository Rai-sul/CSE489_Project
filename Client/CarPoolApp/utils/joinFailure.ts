/** Join refusals that mean the pool changed under the rider: its riders or its fit. */
const POOL_CHANGED_CODES = ['POOL_CHANGED', 'ROUTE_NOT_COMPATIBLE'];

/** Join refusals that mean the listed pool can't take the rider any more. */
const POOL_GONE_CODES = ['POOL_FULL', 'POOL_NO_LONGER_JOINABLE', 'POOL_NO_LONGER_ACTIVE', 'POOL_NOT_FOUND', 'ALREADY_IN_POOL'];

/**
 * Whether the server surely refused the join. A timeout (408), a dropped
 * connection (0) or a server error (5xx) says nothing about it: the join may
 * have gone through before the answer was lost. 503 ROUTING_UNAVAILABLE is a
 * refusal made before anything was saved.
 */
function isRefusal({ code, status }: { code?: string; status?: number }): boolean {
  if (!code || status === 0 || status === 408) return false;
  return status === undefined || status < 500 || code === 'ROUTING_UNAVAILABLE';
}

/**
 * After a failed join. A ride the server surely refused is cancelled, so no
 * ride is left without a pool; when the list on screen is out of date the
 * rider is told why and it is searched again ('RESEARCHED'), otherwise they
 * are told what went wrong ('FAILED'). When the answer was lost, the pool is
 * asked whether the ride made it in: then the join stands ('JOINED'); if it
 * can't be told, the ride is left alone ('UNCONFIRMED'), since cancelling a
 * ride that is in the pool would strand the rider.
 */
export async function recoverFromFailedJoin(
  failure: { error?: string; code?: string; status?: number },
  rideId: string,
  actions: {
    cancelRide: (rideId: string, reason: string) => Promise<unknown>;
    notify: (title: string, message: string) => void;
    research: () => void;
    /** true when the ride is in the pool, false when not, null when that can't be found out */
    joinedAnyway: () => Promise<boolean | null>;
  }
): Promise<'JOINED' | 'RESEARCHED' | 'FAILED' | 'UNCONFIRMED'> {
  if (!isRefusal(failure)) {
    const joined = await actions.joinedAnyway().catch(() => null);
    if (joined === true) return 'JOINED';
    if (joined === null) {
      actions.notify('Could not confirm your join', 'Check your ride in a moment before trying again.');
      return 'UNCONFIRMED';
    }
  }

  await actions.cancelRide(rideId, 'Could not join the pool').catch(() => undefined);

  if (failure.code && POOL_CHANGED_CODES.includes(failure.code)) {
    actions.notify('This pool changed', 'It no longer fits your trip. Here are the pools that do.');
    actions.research();
    return 'RESEARCHED';
  }
  if (failure.code && POOL_GONE_CODES.includes(failure.code)) {
    const reason = (failure.error || 'It can no longer take you').replace(/\.$/, '');
    actions.notify('This pool is no longer available', `${reason}. Here are the pools you can join now.`);
    actions.research();
    return 'RESEARCHED';
  }

  actions.notify('Could not join the pool', failure.error || 'Please try again.');
  return 'FAILED';
}
