# Pool matching

RidePool decides which riders can share a pool and in which order the car
stops. The Google Maps app picks the roads while the driver drives.

Code: `Server/src/services/poolMatching.service.ts` (orchestrator),
`Server/src/utils/stopOrder.ts` (engine), `Server/src/services/osrm.service.ts`
(road times), `Server/src/config/matching.ts` (rules).

## Search (`GET /api/pools/search`)

1. **Basic filters.** The database query keeps pools of the rider's vehicle
   type in `SCHEDULED`, `WAITING_FOR_RIDERS` or `WAITING_FOR_DRIVER`, not
   deleted, with at least one rider, that the rider neither created nor
   drives. In memory: seats (capacity is `CONSTANTS.VEHICLE_CAPACITY`, CAR 3,
   CNG 2), liveness (an instant pool gathering riders only within 40 s of
   creation; an advance pool only inside its Active Pickup Range),
   FEMALE_ONLY both ways, and never a pool the rider is in or has left
   (`pool_members` keeps one row per rider and pool, so a pool can't be
   joined twice).
2. **Shortlist (H3).** A pool is a candidate when the rider's pickup and
   drop-off each lie within `MATCH_SHORTLIST_RING` res-7 cells of an active
   member's trip line (the H3 path from their pickup cell to their drop-off
   cell). Closest first, at most `MATCH_OSRM_CANDIDATES`.
3. **OSRM screen.** One OSRM `/table` per candidate (members in join order,
   then the rider; at most 4 in flight). The engine tries every stop order
   (6 for two riders, 90 for three) with each pickup before its drop-off and
   keeps the fastest order that passes both rules, with the time limits
   loosened by `MATCH_OSRM_SCREEN_FACTOR`.
4. **Rank** by added driving, then the largest rider delay, then the rider's
   time in the car, then pool id.
5. **Final check** for the top `MATCH_GOOGLE_FINALISTS`, in parallel: one
   Google `computeRoutes` (TRAFFIC_AWARE, durations only, 5 s timeout) on the
   frozen order under the time-of-day limits. Without Google (off, backing
   off, failing) the engine runs again on the OSRM table with the base limits
   and the result says `trafficChecked: false`; when Google is off or backing
   off for the whole search, every screened pool gets that free check. At
   most `MATCH_GOOGLE_FINALISTS` pools are shown.
6. **Rank again** and return `PoolMatchSummary` cards: seats, your extra
   minutes, your pickup stop, your trip minutes, and whether traffic was
   checked. No other rider's ride id.

A pin with no road near it answers 422 `PIN_NOT_ROUTABLE`; OSRM down gives
`routing_unavailable: true` with no matches.

## Rules

- **Delay:** each rider's time in the car ≤ their solo time +
  min(`MATCH_MAX_EXTRA_MINUTES`, `MATCH_MAX_EXTRA_PERCENT` % of solo).
- **Added driving:** the best order with the new rider, minus the best order
  without, ≤ `MATCH_MAX_ADDED_DRIVING_PERCENT` % of the new rider's solo
  distance (OSRM distances).
- **Office hours:** `MATCH_TRAFFIC_WINDOWS` (Dhaka time) may raise the time
  limits for the Google check; the screen uses those × the screen factor;
  OSRM-only answers always use the base limits.

See `__docs__/reference/environment.md` for every variable.

## Join (`POST /api/pools/:poolId/join`)

The filters again, then the match again on the ride row's coordinates (a
Google result from the search is reused for `MATCH_GOOGLE_REUSE_SECONDS` if
the order is the same), then `atomic_join_pool` with the planned stop order.
The function saves the order only if the pool still has exactly those riders;
otherwise it refuses with `POOL_CHANGED`. A repeated join for a ride already in
the pool answers as joined. When the app loses the answer (timeout, dropped
connection, 5xx) it asks the pool whether its ride made it in before doing
anything, and never cancels a ride it can't account for. On a refused join the
app cancels the ride it just created and tells the rider why; when the list is out of date
(`POOL_CHANGED`, `ROUTE_NOT_COMPATIBLE`, `POOL_FULL`, `POOL_NO_LONGER_*`,
`POOL_NOT_FOUND`, `ALREADY_IN_POOL`) it also searches again
(`Client/CarPoolApp/utils/joinFailure.ts`). The fare comes from the OSRM totals
along the saved order.

## Other flows

- **Advance auto-assign** uses the same shortlist and engine on OSRM with the
  base limits (no Google), ranks by added driving, then time gap, then pool
  id, and saves the order through `atomic_assign_advance_booking`.
- **Priyo Sathi:** invite eligibility and accept run the same engine; accept
  follows the join path and creates the ride only after the match passes.
- **Preview** re-runs the match without any new Google call.

Every flow that orders stops reads `pools.stop_order`; see
[combined-route.md](./combined-route.md).
