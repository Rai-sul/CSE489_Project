# RidePool Pool Matching Architecture — Architecture Review and Implementation Prompt

Checked against the code on 2026-09-27 (branch `PoolJoinv2`). If the code has changed since, the code wins: re-check any fact below before you rely on it.

Act as a senior software architect and engineer. Redesign pool matching in RidePool-MVP so it is road-aware, cheap, explainable and safe under concurrency, without turning RidePool into a navigation app.

> **RidePool decides which riders can share a pool and the pickup/drop-off order. The Google Maps app picks the roads and handles traffic while the driver drives.**

**How to work:** check section 2 against the code, then brainstorm → short spec → short plan → implement inline → one fresh review at the end. Keep every artifact short. Build a few TypeScript modules with strong types, rules in config, and pure, unit-tested matching logic. No large-pool machinery, no dozens of tiny services.

## 1. Target pipeline

```text
Search  basic filters → H3 shortlist → one OSRM table per candidate
        → insertion engine (best stop order, loose screening limits) → top N finalists
        → one Google traffic check per finalist (order frozen) → rank → rider sees pools
Join    re-check filters → re-run the match for that pool with the current members
        → atomic_join_pool (seat + membership guard, saves the stop order)
Trip    in-app maps: stop pins + moving driver only → driver taps Navigate
        → Google Maps app drives to the next stop
```

| Layer | Answers | Never |
|---|---|---|
| H3 | Which pools are worth checking? | decides a match |
| OSRM (self-hosted, static road network) | What does each leg cost when the car obeys one-way streets and U-turn rules and stops on the rider's side of the road? | stands in for live traffic |
| Insertion engine (pure TS) | What is the best valid order for the whole pool plus the new rider, and does every rider stay within the rules? | assumes the creator is picked up first |
| Google Routes `computeRoutes` | How long does this already-chosen order take in traffic right now? | chooses or reorders stops, returns geometry |
| `atomic_join_pool` | Is the decision still true at the moment of joining? | |
| Google Maps app | Which road should the driver take right now? | |

## 2. What exists today

| Component | Today | Verdict |
|---|---|---|
| `poolMatching.service.ts` `findMatchingPoolsEnhanced` (used by `GET /api/pools/search` and `POST /api/rides/request`) | H3 query, then a 0–100 score against the pool row only, which holds the creator's pickup and the pool destination. Pass mark 30. The 35-point "route overlap" term receives a 0–1 value and divides it by 100, so it adds at most 0.35. 20 points reward pool fullness. | REUSE the query, `filterByLiveness`, `isAdvancePoolJoinableNow`. REPLACE the scoring. |
| same file, `isRideCompatibleWithPool` | Re-check used by instant join, advance auto-assign and Priyo Sathi accept. The only hard route rule is "destinations within 5 km"; pickup distance only lowers the score. | REPLACE with the engine |
| same file, `findMatchingPools` | Never called | REMOVE |
| `routeOverlap.service.ts` | Reached only when route coordinates are passed, and no caller passes them. "Route overlap" today is the straight-line gap between destinations. | REMOVE, with its test |
| `smartRoute.service.ts` `selectOptimalOrder` / `evaluateCandidate` | Exact pickup-before-drop-off search with the same min(7 min, 25%) caps, on a Google TRAFFIC_AWARE_OPTIMAL matrix or a straight-line fallback (6.4 km/h). The caps are soft: it returns the least-bad order flagged `constraintsSatisfied: false`. Runs only after matching (`/combined-route`, `/navigation-link`, lookup timer, advance dispatch). Cached 2 h. | REFACTOR: move the order search into the engine; drop the matrix and geometry calls |
| `rideEstimation.service.ts` `orderStopsOptimally` | A third ordering: greedy nearest neighbour on straight lines, always starting at the first member's pickup, no caps. Feeds `/pools/:id/preview`, `/pools/:id/route` and the pool fare. | REPLACE with the stored order |
| `googleMaps.service.ts` | Traffic matrix and fixed-order `computeRoutes` (both TRAFFIC_AWARE_OPTIMAL; the second asks for polylines), a back-off after 403s, deep-link builders | REUSE the key handling, back-off and link builders. NEW durations-only call. |
| `atomic_join_pool` | Locks the pool row; checks status, Active Pickup Range, seats, duplicate member, and gender from the profile | REFACTOR (section 9) |
| `pools` table | No stop order | NEW column |
| Priyo Sathi | Invite eligibility is H3 rings only (`isCompanionEligibleForInvite`). Accept selects the pool without `pickup_lat/lng`, so the score is `NaN`; `NaN < 30` is false, so the check passes. | REPLACE with the engine |
| Advance `findCandidatePools` | Own query (time window, same gender), then `isRideCompatibleWithPool`, ranked by score, then time gap, then fullness | REUSE the query and time rules. REPLACE the route check and ranking. |
| Rider `AvailablePoolCard.tsx` | Shows `score * 100` (57 becomes "5700%") with colour thresholds meant for 0–1; "Route Match %" is the destination gap; "Detour" is the straight line to the creator's pickup at 6.4 km/h; seats fall back to 1/max because search sends no counts | REFACTOR (section 12) |
| Route lines | Rider `GoogleMapView` (solo estimate line and trip line), driver `TripProgress` and `map/MapView`, hooks `useCombinedRoute` / `usePoolRoute`, server geometry in `/combined-route`, `/route`, `/preview` | REMOVE (section 12) |
| Navigate | `GET /api/pools/:id/navigation-link` builds a whole-trip URL from smartRoute's order, with an `origin` | REFACTOR (section 13) |
| OSRM | none | NEW |

New code. Names are suggestions; keep the repo's flat `services/*.service.ts` layout:
- `src/utils/stopOrder.ts`: the pure engine (orders, rules, added driving, best order). No I/O.
- `src/services/osrm.service.ts`: OSRM `/table` client with a timeout and a cache.
- `googleMaps.service.ts`: one new durations-only method.
- `poolMatching.service.ts`: rewritten as the orchestrator.
- `config.matching` (section 7) and `config.osrm` in `config/env.ts`, validated at startup.
- One migration.

## 3. Basic filters

Already there (DB query and `filterByLiveness`): same `vehicle_type`; `current_passengers < max_passengers`; status `SCHEDULED`, `WAITING_FOR_RIDERS` or `WAITING_FOR_DRIVER`; not the creator or the driver; FEMALE_ONLY both ways, from the stored profile (`resolveGenderRestriction`); an instant pool in `WAITING_FOR_RIDERS` only within 40 s of `created_at`; an advance pool only inside its Active Pickup Range; cooldown on join; advance riders never join by hand.

Gaps to close: search ignores `deleted_at`. Join never re-checks the 40 s window, and the in-memory timer that cancels lone pools is lost on a restart. The vehicle-type check lives only in `isRideCompatibleWithPool`, so keep it when that goes; the RPC checks neither.

There is no separate "locked" or "expired" state. Locked means a driver has accepted (`READY_TO_START` and later). Expired means the 40 s window (the lookup timer then cancels a lone pool or moves it to `WAITING_FOR_DRIVER`) or the Active Pickup Range has passed.

## 4. H3 shortlist

Today a pool is found only when the rider's pickup is near the **creator's** pickup (res 9, ring 6, about 2 km, widening to ring 8) **and** the rider's destination is near the pool destination (res 7, ring 2, about 5 km). A rider whose pickup lies mid-route, such as Farmgate on a Mirpur 10 → Motijheel pool, is never found.

Change: shortlist on every active member's stops (`rides.pickup_h3_index` / `dropoff_h3_index` through `pool_members`), with config radii wide enough for mid-route riders and a config cap on how many candidates go to OSRM. The `extended_pickup_h3` / `extended_search_h3` columns exist only to widen the creator-based search; retire them once this lands.

## 5. OSRM

- Self-host `osrm-backend` on the Geofabrik Bangladesh extract (about 338 MB). The public demo server is for development only: non-commercial, at most 1 request per second, no SLA, and it runs the stock profile. This machine has no Docker: build the client against the demo server (throttled and cached), but the profile work below needs your own build on a Linux host. Unit tests mock OSRM.
- One `/table` call per candidate, with `annotations=duration,distance`, over the pool's stops plus the new rider's two (at most 8 points). OSRM takes `lng,lat`. A `null` cell means there is no road route. Never set `fallback_speed`: it fills those cells with straight-line guesses.
- OSRM durations are free-flow. Dhaka traffic is much slower, which is why finalists get a Google check.
- Use our own profile, copied from `car.lua`, plus a CNG variant. CNGs may not use the Dhaka Elevated Expressway. It is tagged `motorcycle=no` and has no toll tag, so the CNG profile must avoid that tag; `exclude=toll` won't do it. BRT Line 3 is also tagged motorway: check its access tags before trusting car routes.
- Write down how the data is refreshed (for example a weekly rebuild), and put the dataset date in cache keys.

### One-way roads, U-turns and the side of the road (required)

- **Left-hand traffic.** OSRM decides which side is the kerb from each road's driving side. Set `properties.left_hand_driving = true` in our profile: Bangladesh is left-hand, and this doesn't rely on detection. Recent OSRM versions also detect the side from coordinates; old 5.x builds otherwise assume right-hand traffic. Check it on every server you use, the demo server included (smoke test in section 17).
- **Side of the road.** Send `approaches=curb` for every stop in every request. On a two-way road the car then reaches and leaves each stop with the stop on its left, which is the rider's side. OSRM works out the side from where the pin sits relative to the road, so send the pin exactly as the rider set it, never a point snapped to the road or its centre line. On one-way roads OSRM ignores `curb`, so a pin on either side stays reachable. Keep the approach in config (`curb`; use `unrestricted` only to measure the difference).
- **U-turns.** With the default approach, chaining table cells lets the car reach a stop heading one way and leave it heading the other: a free U-turn at every stop. `curb` removes that, so every turnaround is routed and timed. Beyond the stops, `car.lua` turns around only at junctions and dead ends (20 s penalty), obeys OSM `no_u_turn` restrictions, and can change direction on a divided road only where the map connects the two carriageways (a junction or a mapped median opening). Where a U-turn ban isn't mapped, OSRM will turn there: check the main roads you serve, raise the penalty in our profile, and tune it by logging OSRM and Google leg times side by side. If you call `/route` for a chosen order, pass the same approaches and `continue_straight=true`.
- **One-way roads.** The profile honours `oneway=yes`, `oneway=-1` and implied one-ways (motorways, roundabouts), so the table is directed: A→B is not B→A. Use each cell only in its own direction; never mirror or average cells. OSRM applies the plain `oneway` tag at all hours and ignores time-based `oneway:conditional`. Spot-check the one-way tags on the corridors you serve: a missing tag lets OSRM send cars the wrong way.
- **Snapping.** Pass `radiuses` (for example 75 m) so a pin is never snapped to a distant road. In our profile, set `is_startpoint = false` on flyovers and the elevated expressway: with the default `snapping`, a pin under a flyover then snaps to the road below, where a car can actually stop.

## 6. Insertion engine

- Load every active member's pickup and drop-off from `rides`, add the new rider, and search the stop orders. The creator is not assumed to be first.
- Each rider's pickup comes before their drop-off. A pool holds at most 3 riders (CAR; CNG holds 2), so there are at most 90 valid orders (6 for CNG). Enumerate them all on the directed table from section 5, reusing smartRoute's search with hard caps. No heuristics, dynamic programming or large-pool code.
- Riders only join before a driver is assigned: `atomic_join_pool` allows `SCHEDULED`, `WAITING_FOR_RIDERS` and `WAITING_FOR_DRIVER`, and a driver's accept moves the pool to `READY_TO_START`. So the first stop is free, and each join may re-plan the whole order as long as every existing rider still passes.
- The same module serves search, join, advance auto-assign, Priyo Sathi and the stored trip order, so matching and routing can never disagree.

## 7. Rules (all changeable without code changes)

Every rule number lives in `config.matching` (`config/env.ts`), read from an env var with the default below, the same way `config.advanceBooking` works. To change a rule, set the env var on the server and restart; no code change. List every variable in `Server/.env.example`. Validate them with zod at startup and refuse to start on a bad value: the existing `parseInt(...)` pattern turns a typo into `NaN`, and `NaN` comparisons pass silently (the Priyo Sathi bug).

| Rule | Env var | Default |
|---|---|---|
| Extra time a rider may lose: minutes cap | `MATCH_MAX_EXTRA_MINUTES` | `7` |
| Extra time a rider may lose: % of their solo time | `MATCH_MAX_EXTRA_PERCENT` | `25` |
| Extra driving a new passenger may add: % of their solo trip | `MATCH_MAX_ADDED_DRIVING_PERCENT` | `75` |
| Different time limits by time of day (office hours) | `MATCH_TRAFFIC_WINDOWS` (JSON) | empty: same limits all day |
| How much looser the OSRM screen's time limits are | `MATCH_OSRM_SCREEN_FACTOR` | `1.5` |
| Pools sent to Google per search (N) | `MATCH_GOOGLE_FINALISTS` | `5` |
| Google traffic check on or off | `MATCH_TRAFFIC_CHECK` | `true` |

- **Rider delay:** each rider's in-vehicle time (their pickup to their drop-off along the order) ≤ solo time + min(`MATCH_MAX_EXTRA_MINUTES`, `MATCH_MAX_EXTRA_PERCENT`% of solo time). Set either one very high to rely on the other alone. smartRoute hard-codes 7 and 25 today (`MAX_EXTRA_DETOUR_SECONDS`, `MAX_EXTRA_DETOUR_PERCENT`); those constants go.
- **Added driving:** best route with the new passenger minus best route without ≤ `MATCH_MAX_ADDED_DRIVING_PERCENT`% of the new passenger's solo trip, so a new passenger can't add a huge detour. This is a RidePool product rule, not a routing law. Measure it as distance, on OSRM (Google gives no "without" route).
- A pool is valid only if both rules hold for every rider.
- **Office hours.** Traffic times run longer at rush hour, so the two time limits can differ by time of day. `MATCH_TRAFFIC_WINDOWS` holds a list of windows, for example:

  ```json
  [{ "name": "office-morning", "days": ["SUN","MON","TUE","WED","THU"], "from": "08:00", "to": "10:30", "maxExtraMinutes": 10, "maxExtraPercent": 35 },
   { "name": "office-evening", "days": ["SUN","MON","TUE","WED","THU"], "from": "17:00", "to": "20:00", "maxExtraMinutes": 10, "maxExtraPercent": 35 }]
  ```

  A window that matches the current Dhaka time replaces only the numbers it sets. Which limits apply:
  - Google traffic times: the matching window's limits, otherwise the base ones.
  - OSRM screen: the same time limits × `MATCH_OSRM_SCREEN_FACTOR`, so the screen is never stricter than the Google check. Added driving is decided on OSRM alone, so the screen applies it at its real value, never loosened.
  - OSRM times as the final answer (Google off or failing, and advance bookings): always the base limits, because free-flow times don't grow at rush hour.

  Match windows in Asia/Dhaka time (UTC+6), never the server clock: the host may run on UTC, and the server has no time-zone handling today. Put the example in `.env.example` only, and confirm the real hours and numbers with me in the spec step.
- The engine receives the rules as an argument; no rule number appears anywhere else in the code. Log which rule set decided each search and join (base, or the window's name).
- If you ever need to change rules without a restart, keep them in a backend-only settings row read through a short cache. Not `app_metadata`: per the migrations it has no row-level security, so anyone with the anon key can edit it.

## 8. Google traffic check (finalists only)

- One `computeRoutes` per finalist: origin = first stop, `intermediates` = the frozen order, destination = last stop, `routingPreference: TRAFFIC_AWARE`, field mask `routes.legs.duration,routes.legs.staticDuration,routes.legs.distanceMeters`. No polylines, no `optimizeWaypointOrder`, no Route Matrix. Legs match consecutive stops one to one. The existing calls use TRAFFIC_AWARE_OPTIMAL; only switch to it if measurements justify the extra latency.
- Set `sideOfRoad: true` and `vehicleStopover: true` on every stop, so Google times the same kerb-side stops as OSRM. Both are Pro features and the request is already Pro, so the price doesn't change.
- Billing (checked 2026-09-27): a traffic-aware `computeRoutes` is billed per request as "Routes: Compute Routes Pro". The Route Matrix is billed per element. Never send one request per possible order.
- One ordered route gives no solo traffic times. Estimate each rider's solo traffic time as their OSRM solo time × (Google total ÷ OSRM total for this order). This step therefore mainly re-checks the minutes cap (base or office-hours, section 7) and supplies real minutes for the card. Accept that limit.
- If the frozen order fails in traffic, reject the pool. Don't ask Google for another order.
- **Billing is off on the server key's Google project today, so every Routes call returns 403.** When Google fails or is backing off, keep the OSRM-valid finalists with `trafficChecked: false`, apply the base limits to OSRM times, and never label those minutes as traffic minutes. `MATCH_TRAFFIC_CHECK=false` turns this step off.
- Advance auto-assign skips Google: the pickup may be days away.

## 9. Join and database

`POST /api/pools/:poolId/join { ride_id }`:
1. Re-run the filters, including the 40 s and vehicle-type checks.
2. Re-run the match for this pool with the current members and the ride row's coordinates (not the search's). Reuse the search's Google result if the members and coordinates are unchanged and it is younger than `MATCH_GOOGLE_REUSE_SECONDS` (default 180); otherwise make one fresh call under the same failure policy. The join uses the limits for its own time, so a pool found at 10:29 may be refused at 10:31 when a window ends; that's expected.
3. Call `atomic_join_pool` with the stop order. Under the row lock, the RPC checks that the order covers exactly the current active members plus the new ride, each pickup before its drop-off. If not, it raises `POOL_CHANGED`. It saves the order in the same transaction: a new `pools.stop_order jsonb`, items `{ride_id, type}`.

Also:
- `atomic_leave_pool` removes the leaver's two stops in its transaction (removing stops can't break the others' limits). `atomic_assign_advance_booking` saves the order the same way. Creating a pool saves the creator's two stops.
- New RPC arguments create a new overload, so drop the old 3-argument `atomic_join_pool` in the same migration. Today it is SECURITY DEFINER and executable by `anon` and `authenticated`, and it takes the user id as an argument, so anyone with the anon key can call it directly and skip every server check. Revoke EXECUTE from PUBLIC, `anon` and `authenticated`, and grant it to `service_role` (the server calls it through `supabaseAdmin`).
- The live Supabase project is not baselined: never run `supabase db push`. Apply the migration by hand in the SQL editor, before deploying the server that calls it. There is no Docker here, so test the SQL with PGlite.
- Join rejections map to codes in `JOIN_REJECTIONS` (`pool.controller.ts`). Add `POOL_CHANGED` there and have the app refresh the pool list on it.
- The app calls `POST /api/rides/request` right before joining, and that endpoint runs the whole search again. Remove that search, or every join pays for OSRM and Google twice.

## 10. Result, reasons, ranking

```ts
type RejectionReason =
  | 'POOL_STATE_INVALID' | 'SEAT_UNAVAILABLE' | 'NO_ROAD_ROUTE' | 'INVALID_STOP_ORDER'
  | 'EXCESSIVE_RIDER_DELAY' | 'EXCESSIVE_ADDITIONAL_DRIVING' | 'ROUTING_UNAVAILABLE';

interface Stop { rideId: string; type: 'PICKUP' | 'DROPOFF' }

interface MatchResult {
  poolId: string;
  valid: boolean;
  rejectionReason?: RejectionReason;
  stopOrder: Stop[];
  totalDistanceMeters: number;
  totalDurationSeconds: number;
  riders: { rideId: string; soloDurationSeconds: number; pooledDurationSeconds: number; extraSeconds: number }[];
  addedDrivingMeters: number;
  trafficChecked: boolean;
}
```

- Put these types in `Server/src/types` and mirror them in the apps' types. Nothing imports the `shared/` package today, whatever CLAUDE.md says.
- Use these reasons in the search's `analytics.incompatibleReasons` instead of today's free-text keys.
- Rank valid pools only: added driving (m), then the largest rider delay, then the new rider's pooled time, then pool id. Seats and fullness never add points.

## 11. One engine for every flow

- Instant search and join: sections 3 to 10.
- Advance auto-assign (`advanceBooking.service.ts` `findCandidatePools`): keep its query and the time window (enforced in `atomic_assign_advance_booking`); use the engine instead of `isRideCompatibleWithPool`; rank by added driving, then time gap. Editing a booking (`PATCH /api/advance-bookings/:rideId`) already re-runs matching.
- Instant riders backfilling an advance pool: the normal search and join, still behind `isAdvancePoolJoinableNow`.
- Priyo Sathi: invite eligibility and accept both run the engine on the full pool, so load the members' rides. Use `resolveGenderRestriction` there too; accept currently takes `gender_restriction` from the request body.
- Everything that orders stops reads the stored order: `/preview`, the fare (`recalculatePoolFare` keeps its formula; only the route distance changes source), the trip screens and navigation.

## 12. Apps

- Search card (`AvailablePoolCard.tsx`, fed by `RideConfirmation.tsx`): show only values the server computed, for example "About +3 min for your trip", "Your pickup: 2nd", "2 seats left". The search response must carry the seat counts. Drop the score, "Route Match %" and the straight-line "Detour".
- Maps show pickup pins, drop-off pins and the moving driver (`DriverMarker.tsx` stays). No route lines anywhere: remove the `Polyline`s in the rider's `GoogleMapView` and the driver's `TripProgress` and `map/MapView`. Replace the geometry fetching in `useCombinedRoute` / `usePoolRoute` with the stored order, and number the pins by it. The trip screens' "Smart Route" cards (traffic level, snapshot and degraded notes) become a plain ordered stop list. Update the tests that assert polylines.
- Server: retire `/combined-route` (and its no-op `/update`) and the geometry in `/route` and `/preview`. Stop requesting polylines.

## 13. Navigation

- Track stop progress. There is none today: `POST /api/driver/ride/start` sets every ride to `IN_PROGRESS`, so a pickup can't be told apart. Record completion per stop (for example `done_at` on each `stop_order` item) in `POST /api/driver/pickup/:passengerId` and `/dropoff/:passengerId`. The next stop is the first one not done.
- Default button, "Navigate to next stop": `https://www.google.com/maps/dir/?api=1&destination=LAT,LNG&travelmode=driving&dir_action=navigate` with **no origin**, or the Android intent `google.navigation:q=LAT,LNG&mode=d`. Google Maps starts turn-by-turn only when the origin is omitted or close to the phone. Today's links set `origin` to the first stop or a cached driver position, so Maps may open a route preview instead.
- Optional "whole trip": the remaining stops as `waypoints`, with no origin. The Maps app takes up to 9 waypoints, mobile browsers only 3. The `google.navigation:` intent drops waypoints.
- Maps URLs can't carry the side of the road. Send the rider's pin as they set it (not a road-snapped point), so Google Maps can see which side they're on.
- Don't expect Google Maps to follow OSRM's roads.

## 14. Failures

- H3 finds nothing: no matches; the existing alternatives offer Create Pool.
- OSRM returns a `null` cell: `NO_ROAD_ROUTE`.
- OSRM answers `NoSegment` for the rider's pin (no road a car can stop on within the radius): ask the rider to move the pin. Don't widen the radius silently.
- OSRM is down: one quick retry, then search returns no matches with `ROUTING_UNAVAILABLE` and join refuses. Never fall back to straight lines, as smartRoute and rideEstimation do today.
- Google fails: section 8.
- A ride's coordinates change: recompute its match.

## 15. Caching (`unifiedCacheService`: Redis, or memory in MVP mode)

- OSRM tables: key = profile + dataset date + approach + coordinates in request order, rounded to about 1 m. Long TTL; safe to reuse. Never reuse an A→B cell for B→A.
- Google results: key = pool id + member ride ids + the new rider's coordinates. TTL of a few minutes; used only between search and join.
- Never cache membership, seats, pool state or trip state. The RPC has the final word.
- Delete the smart-route and preview-route caches together with the route lines.

## 16. Observability

There is no metrics backend, only the winston logger. Log one structured line per search and per join, without coordinates or user ids, with: `basic_filter_rejections`, `h3_candidate_count`, `osrm_latency_ms`, `osrm_rejections`, `insertion_ms`, `google_requests`, `google_latency_ms`, `google_failures`, `google_rejections`, `valid_pool_count`, `final_join_conflicts`, `rejection_reason_counts`, `rule_set` (base or the window's name), and each finalist's OSRM and Google leg seconds side by side. Use them to tune the radii, the screening factor, N, the rules, the office-hours windows and the U-turn penalty.

## 17. Tests and checks

- Server (vitest, `Server/tests/unit`): order counts (6 and 90), precedence, the boundary where the minutes cap takes over from the percent cap, the added-driving rule, missing or `NaN` coordinates rejected, ranking, the OSRM client (`lng,lat`, `null` cells, timeout), the Google call (TRAFFIC_AWARE, no polyline field, one request per finalist, failure gives `trafficChecked: false`), and the join's `POOL_CHANGED`.
- Rules come from config: raising `MATCH_MAX_EXTRA_MINUTES`, `MATCH_MAX_EXTRA_PERCENT` or `MATCH_MAX_ADDED_DRIVING_PERCENT`, or adding a window, flips a borderline pool; windows are matched in Dhaka time (Sunday 02:45 UTC is 08:45 in Dhaka, inside the morning example); OSRM-only decisions ignore windows; a bad env value or bad window JSON stops the server at startup.
- Road rules, with mocked or recorded tables: a one-way pair where A→B ≠ B→A changes the best order; a pin on the far side of a two-way road adds a turnaround that `unrestricted` would hide; a pin on the right-hand side of a one-way street stays reachable; `radiuses`, `approaches=curb` and no `fallback_speed` are sent on every table call.
- Smoke test on our own build after every data rebuild: a pin on the west side of a two-way north–south street is reached heading north (left-hand traffic); leaving a stop towards a point behind it includes a turnaround; a pin under a flyover snaps to the road below. Run the left-hand check once against the demo server too, before developing against it.
- Record OSRM tables (with `approaches=curb`) for the Dhaka cases once and replay them: reject Mirpur 10 → Gulshan 1 into a Mirpur 10 → Karwan Bazar pool (+54% for the rider) and Ibrahimpur → Farmgate into a Banani → Farmgate pool (+40%, across the Cantonment); accept a Natun Bazar pickup on a Rampura → Jamuna Future Park pool (+4% for the creator). Today's matcher gets all three wrong.
- Rewrite `poolMatching.service.test.ts`, `smartRoute.service.test.ts` and `advanceDispatch.service.test.ts`; delete `routeOverlap.service.test.ts`. Run `npm test` and `npm run build`.
- Apps: update `GoogleMapView.native.test.tsx`, `RideConfirmation.test.tsx`, `useCombinedRoute.test.ts` and `usePoolRoute.test.ts`. Run `npm test`, `npx tsc --noEmit` and `npm run lint`.

## 18. Suggested order (each step can ship on its own)

1. Engine, OSRM client, our OSRM profile (left-hand, kerb side, snapping, U-turn penalty), config and tests, with no behaviour change.
2. Search and join on the engine; the migration (stop order, guard, grants); remove the search inside `POST /api/rides/request`.
3. Google traffic check, behind its switch.
4. Advance auto-assign and Priyo Sathi on the engine.
5. Apps: search card, pins-only maps, stop progress, next-stop navigation.
6. Remove dead code: `routeOverlap.service.ts`, `findMatchingPools`, the scoring, smartRoute's geometry, the greedy ordering, `/combined-route`.

## Don't

- use H3 as the matcher, or OSRM as a traffic source
- send every candidate to Google, or let Google choose or reorder stops
- request or draw route geometry
- trust the client for seats, gender or coordinates
- keep a second compatibility rule anywhere
- send road-snapped pins to OSRM, or mirror its table
- fall back to straight lines, including OSRM's `fallback_speed`
