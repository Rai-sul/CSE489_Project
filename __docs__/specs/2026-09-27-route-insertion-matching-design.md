# Road-aware pool matching (OSRM + insertion engine)

Date: 2026-09-27 · Status: approved design, not yet built

Source: `__docs__/guides/RidePool Pool Matching Architecture — Merged
Architecture Review and Implementation Prompt.md` (the "prompt"). This spec only
adds the decisions and rules agreed on top of it. Where they differ, this spec
wins.

## Goal

Pools are matched on real road times (OSRM), with every rider kept within a
fixed delay limit, one stored stop order per pool, and at most one Google call
per finalist. RidePool picks the riders and the stop order. The Google Maps app
drives.

## Decisions (agreed with the user)

1. Build all six steps of prompt §18, in order.
2. **Office hours:** `MATCH_TRAFFIC_WINDOWS` = Sat–Thu 08:00–10:30 and
   17:00–20:00 (Dhaka), `maxExtraMinutes` 10, `maxExtraPercent` 35. The server
   default stays empty. The value goes in `.env.example` and `Server/.env`.
3. **Shortlist:** a pool is a candidate when the rider's pickup and drop-off
   are each within `MATCH_SHORTLIST_RING` (default 2) res-7 rings of some
   active member's trip line. The trip line is the H3 path cells from that
   member's pickup cell to their drop-off cell. Rank candidates by the rider's
   pickup plus drop-off grid distance to the nearest trip-line cell. Send at
   most `MATCH_OSRM_CANDIDATES` (default 8) to OSRM.
4. **Leaving:** a trigger on `pool_members.left_at` (NULL → set) removes that
   ride's stops from `pools.stop_order` in the same transaction. This covers
   every leave path.
5. **Trip start:** the first "picked up" moves the pool from READY_TO_START to
   STARTED. `/driver/ride/start` stays, but no longer marks every ride
   IN_PROGRESS.
6. **OSRM host:** outside production the default is the public demo server,
   throttled to 1 request/s. With `NODE_ENV=production` the server refuses to
   start without `OSRM_CAR_URL`.
7. **Grants:** the new and changed functions, plus `atomic_leave_pool`,
   `atomic_accept_pool` and `atomic_confirm_advance_member`, are revoked from
   PUBLIC, anon and authenticated and granted to service_role. Wallet and
   payment RPCs stay a separate task.
8. The migration is tested in PGlite and applied by the user in the SQL editor.
   Never `db push`.

## Rules an implementer can't find in the code

**Engine (`utils/stopOrder.ts`, pure).**
- Enumerate every order with each pickup before its drop-off: 1, 6 or 90
  orders for 1–3 riders. More than 3 riders is an error.
- An order with a null table cell is unroutable. A rider's solo time is the
  directed cell pickup→drop-off. Their pooled time is the sum of the legs
  between them.
- **Delay rule:** pooled − solo ≤ min(max extra seconds, max extra % × solo).
- **Added driving:** chosen order's distance − baseline distance ≤ added % ×
  the new rider's solo distance. The baseline is the fastest order of the
  existing riders alone, with no limits applied.
- **Choice:** the fastest order that passes both rules. Break ties on distance,
  then on the order key.
- **Failure reason:** no routable order → `NO_ROAD_ROUTE`. No order passes the
  delay rule → `EXCESSIVE_RIDER_DELAY`. Otherwise →
  `EXCESSIVE_ADDITIONAL_DRIVING`. `extraSeconds` is reported as max(0, …).
- **Rule sets:**
  - `screen` = the window's time limits (or base) × `MATCH_OSRM_SCREEN_FACTOR`,
    with added driving unchanged.
  - `traffic` = the window's limits, or base.
  - `osrm-final` = always base.
- **Windows:** matched in Asia/Dhaka through `Intl`. Days are `SAT`…`FRI`,
  `from` inclusive, `to` exclusive, and `from < to` is required. The first
  matching window wins. A window replaces only the numbers it sets.

**OSRM (`services/osrm.service.ts`).**
- **Request:** `GET {url}/table/v1/driving/{lng,lat;…}` with
  `annotations=duration,distance`, `approaches=curb` for every point
  (`OSRM_APPROACH`), `radiuses=75` for every point (`OSRM_SNAP_RADIUS_M`) and
  `generate_hints=false`. Never `fallback_speed`.
- **Profile:** CAR uses `OSRM_CAR_URL`. CNG uses `OSRM_CNG_URL`, which falls
  back to the car URL with a warning at startup.
- **Failures:**
  - Timeout (`OSRM_TIMEOUT_MS`, 3000), network or 5xx: one quick retry, then
    `ROUTING_UNAVAILABLE`.
  - `NoSegment` on the new rider's pin: the search returns 422
    `PIN_NOT_ROUTABLE` ("move the pin").
  - `NoSegment` on a member's pin: that pool is `NO_ROAD_ROUTE`.
- **Cache:** key `osrm:table:v1:{CAR|CNG}:{OSRM_DATASET_VERSION}:{approach}:{radius}:{coords 5 dp}`,
  TTL 7 days, successes only.

**Google check (`googleMapsService.computeLegDurations`).**
- **Request:** one `computeRoutes` call with `routingPreference: TRAFFIC_AWARE`
  and field mask
  `routes.legs.duration,routes.legs.staticDuration,routes.legs.distanceMeters`.
  Every waypoint gets `sideOfRoad: true` and `vehicleStopover: true`. The legs
  count must equal stops − 1, otherwise the call counts as failed. It reuses the
  existing 403 back-off.
- **Traffic times:** ratio = Google total ÷ OSRM total along the order (1 if the
  OSRM total is 0). Solo traffic = OSRM solo × ratio. Pooled traffic = the sum
  of Google legs. Distances and added driving stay on OSRM. A failed frozen
  order is rejected.
- **Google fails or is off:** re-run the engine with `osrm-final` on the same
  table, and mark the result `trafficChecked: false`.
- **Reuse:** key = pool id + sorted member ride ids + the new rider's
  coordinates (5 dp). TTL `MATCH_GOOGLE_REUSE_SECONDS` (180). Join reuses the
  entry only if its frozen order equals the join's best order.

**Search and join.**
- **Search order:**
  1. DB filters: vehicle, status, `deleted_at IS NULL`, not creator, not driver,
     not already a member, seats, liveness, gender both ways.
  2. Shortlist.
  3. OSRM screen.
  4. Rank.
  5. Top `MATCH_GOOGLE_FINALISTS` go to the Google check or `osrm-final`.
  6. Rank again.
- **Ranking:** added driving, then the largest rider delay, then the new rider's
  pooled time, then pool id.
- **Each result carries:** `poolId`, `isAdvance`, `scheduledPickupAt`,
  `currentPassengers`, `maxPassengers`, `seatsLeft`, `yourExtraMinutes`,
  `yourTripMinutes`, `yourPickupStop` (1-based position), `stopCount`,
  `trafficChecked`. It carries no other riders' ride ids.
- **Join:**
  1. Filters again, including the 40 s window and vehicle type.
  2. The match again, with limits for the join's own time.
  3. `atomic_join_pool(p_pool_id, p_user_id, p_ride_id, p_stop_order jsonb, p_join_window_seconds int)`.
- **Join response:** 400 `ROUTE_NOT_COMPATIBLE` + `reason` when the match fails,
  503 `ROUTING_UNAVAILABLE` when OSRM is down.
- **Join rejections:** add `POOL_CHANGED`, `VEHICLE_TYPE_MISMATCH` and
  `RIDE_NOT_AVAILABLE` to `JOIN_REJECTIONS`.
- **App, failed join:** on any join failure the app cancels the ride it just
  created. On `POOL_CHANGED` / `ROUTE_NOT_COMPATIBLE` it shows a message and
  refreshes the list.
- `POST /api/rides/request` only creates the ride.

**Database (one migration).**
- **`pools.stop_order`:** jsonb `[{ride_id, type: PICKUP|DROPOFF, done_at?}]`.
  The migration backfills active pools with the default order: pickups by
  `joined_at`, then drop-offs. The code uses the same default for any NULL.
- **Stop-order check** (`atomic_join_pool`, and
  `atomic_assign_advance_booking` with the new `p_stop_order`): under the row
  lock, the order must list exactly the active members' rides plus the new
  ride, once each, with each pickup before its drop-off. Otherwise raise
  `POOL_CHANGED`. The old signatures are dropped.
- **`atomic_join_pool`** also checks the ride's owner and that it has no pool
  (`RIDE_NOT_AVAILABLE`), the vehicle type (`VEHICLE_TYPE_MISMATCH`), and the
  40 s window for an instant `WAITING_FOR_RIDERS` pool
  (`POOL_NO_LONGER_JOINABLE`).
- **`mark_pool_stop_done(p_pool_id, p_driver_id, p_ride_id, p_type)`:** checks
  the driver, the status (READY_TO_START or STARTED), membership, and that the
  pickup is done before a drop-off. It sets `done_at` once (idempotent), starts
  the pool on a pickup, and sets the ride to IN_PROGRESS / COMPLETED.

**Other flows.**
- **Pool creation** (instant and advance) saves the creator's two stops.
- **Advance auto-assign** keeps its time, status and gender query and uses the
  shared shortlist, the engine on OSRM with `osrm-final`, and no Google. Rank by
  added driving, then time gap, then pool id.
- **Priyo Sathi:**
  - Invite eligibility runs the engine on the inviter's pool plus the friend's
    trip (`osrm-final`), and requires a FEMALE profile for a FEMALE_ONLY pool.
  - Accept follows the join path, with gender from the profile. The ride is
    created only after the match passes.
- **Fare:** `recalculatePoolFare` keeps its formula. Route distance and time
  come from OSRM legs along the stored order. If OSRM fails, skip the update and
  keep the old fare.
- **Preview** re-runs the match from cache: your fare and time, and the stop
  order. It never calls Google: it reuses a cached traffic result or uses
  `osrm-final`. No geometry.
- **Route and navigation endpoints:**
  - `/route` returns the stored order with names, addresses and `done`, plus
    OSRM totals when available. Members and the driver only.
  - `/navigation-link` returns:
    - the next stop: `…/maps/dir/?api=1&destination=LAT,LNG&travelmode=driving&dir_action=navigate`
      with no origin, plus `google.navigation:q=LAT,LNG&mode=d`;
    - the whole trip: the remaining stops, no origin;
    - a rider overview: origin = the first remaining stop.
  - `navigationUrl` / `platformLinks` point to the next stop, so old builds
    still work.
- **Stop progress:** `/driver/pickup|dropoff/:passengerId` finds the driver's
  READY_TO_START/STARTED pool, calls `mark_pool_stop_done` and returns the next
  stop.
- **Lookup timer:** stops writing `extended_*` (the columns are dropped in a
  later migration) and stops precalculating routes. On startup it recovers
  instant `WAITING_FOR_RIDERS` pools: it resolves expired ones and re-arms live
  ones from `created_at`.
- **Removed:** `/combined-route` and `/update`, the smartRoute matrix and
  geometry (the file becomes the stored-route reader), rideEstimation's greedy
  ordering and per-leg Google calls, `routeOverlap.service.ts`,
  `findMatchingPools`, the scoring, and Google's matrix and fixed-order
  geometry calls.
- **Logging:** one `logger.info` line per search and per join, with the prompt
  §16 fields and no coordinates or user ids.

**Apps.**
- **Rider:**
  - Pool card: "About +N min for your trip", "Your pickup: 2nd stop",
    "N seats left", and a "No live traffic" note when unchecked.
  - Maps: no Polylines. Pins are numbered by the stored order. DriverMarker
    stays.
  - Trip screen: a plain ordered stop list with done ticks.
- **Driver:**
  - An ordered stop list, with one button on the next stop ("Picked up X" /
    "Dropped off X").
  - Navigation: "Navigate to next stop" as the main button and "Whole trip" as
    the second.
  - Complete Pool unlocks when every stop is done. The billing dialog stays.
    No Polyline anywhere.

**OSRM build (`Server/osrm/`).**
- `ridepool-car.lua` / `ridepool-cng.lua` wrap upstream `car.lua`:
  `left_hand_driving = true`, a higher U-turn penalty, and
  `is_startpoint = false` on bridges, flyovers and motorways. CNG also skips
  ways tagged `motorcycle=no`. Check BRT Line 3's tags.
- A Linux build script, a weekly refresh, and a smoke-test script: left-hand
  arrival, turnaround, flyover snap.

## Testing

- **Server (vitest):** the prompt §17 list, plus:
  - config validation
  - windows in Dhaka time
  - OSRM request shape
  - Google request shape and failure
  - join `POOL_CHANGED`
  - stop progress
  - timer recovery
  - The Dhaka tables are recorded once from the demo server and replayed.
- **Migration (PGlite):**
  - stop-order check and `POOL_CHANGED`
  - the trigger
  - `mark_pool_stop_done`
  - grants
- **Apps:** update the four named tests. `npm test`, `tsc` and `lint`.
- **Checks:** server `npm test` + `npm run build`.
- **Not possible here:** building our OSRM profile (needs Linux/Docker), a run
  on a phone, and Google (billing is off).

## Rollout

Apply the migration, then deploy the server with its OSRM URL, then ship both
apps. Joins fail between the migration and the deploy, so do them back to back.

## Out of scope

- Wallet and payment RPC grants.
- The pool creator's direct UPDATE on `pools` (RLS `p_pools_update`).
- Dropping `extended_*`.
- A pin check at pool creation.
- Report and history docs.

