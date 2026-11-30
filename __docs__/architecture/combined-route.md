# The stored stop order and navigation

Each pool keeps one stop order in `pools.stop_order`: a list of
`{ ride_id, type: 'PICKUP' | 'DROPOFF', done_at? }`. There is no route
geometry anywhere: the apps draw numbered pins, and the Google Maps app drives.

## Who writes it

- **Create:** a new pool stores its creator's two stops.
- **Join / advance assign / Priyo Sathi accept:** the matching engine's order
  for the pool plus the new rider, saved by the atomic function under the
  pool's row lock (refused with `POOL_CHANGED` if the riders changed).
- **Leave:** a trigger on `pool_members.left_at` removes the leaver's stops.
- **Stop progress:** `mark_pool_stop_done` sets `done_at` once per stop.

Pools without a usable stored order (NULL, malformed, or not listing exactly
the active riders) use the default: every pickup by join time, then every
drop-off (`defaultStopOrder`), keeping any `done_at` already recorded. The
server reader and `mark_pool_stop_done` apply the same rule, so the driver can
always mark the stop the app shows.

## Reading it

`smartRouteService` (`Server/src/services/smartRoute.service.ts`):

- `getStoredRoute(poolId, viewerId, { withTotals })` → the stops in order with
  name, address, location, `done` and `isCurrentUser`, the next stop, and
  optionally the OSRM road totals. Only active members and the driver may read
  it (`NOT_MEMBER` otherwise).
- `routeTotals(poolId)` → road km and minutes along the order, for the fare;
  null when OSRM can't answer (the fare then stays as it was).

## Endpoints

- `GET /api/pools/:poolId/route` → `StoredRoute`.
- `GET /api/pools/:poolId/navigation-link` → `{ nextStop, links: { nextStop,
  wholeTrip, overview }, navigationUrl, platformLinks, orderedStops }`.
  The next-stop link has no origin, so Google Maps starts turn-by-turn from the
  phone; the whole-trip link lists the remaining stops (at most 9 waypoints).
- `POST /api/driver/pickup/:passengerId` and `/dropoff/:passengerId` → mark the
  stop done (409 `PICKUP_NOT_DONE` for a drop-off before the pickup) and answer
  with the next stop. The first pickup starts the trip.
