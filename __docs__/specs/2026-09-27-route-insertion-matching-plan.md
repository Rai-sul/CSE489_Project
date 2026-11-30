# Road-aware pool matching: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pools are matched on OSRM road times by a pure insertion engine,
with a Google traffic check for finalists, one stored stop order per pool, and
next-stop navigation in both apps.

**Architecture:**
- **Engine:** a pure TypeScript engine (`utils/stopOrder.ts`) enumerates every
  valid stop order on a directed OSRM table and applies the configured rules.
- **Orchestrator:** `poolMatching.service.ts` runs filters → H3 corridor
  shortlist → OSRM screen → Google finalists → ranking, and every flow uses
  it.
- **Database:** Postgres stores `pools.stop_order` and guards it under the row
  lock. The apps draw pins only.

**Tech Stack:**
- Server: Express 5, TypeScript, zod v4, vitest, h3-js 4.
- OSRM: self-hosted, with the public demo server for development.
- Google Routes API.
- Database: Supabase Postgres, checked with PGlite.
- Apps: Expo 54 / RN 0.81 / react-native-maps with jest.

**Spec:** `__docs__/specs/2026-09-27-route-insertion-matching-design.md`
(it builds on the prompt in `__docs__/guides/RidePool Pool Matching
Architecture — …Implementation Prompt.md`).

## Global Constraints

- **No commits.** The user said so.
- Never touch the live Supabase project: no `db push`, no MCP writes, no
  `apply_migration`.
- Rule defaults: 7 min, 25 %, added driving 75 %, screen ×1.5, 5 finalists,
  traffic check on, Google reuse 180 s, shortlist ring 2 (res 7), 8 OSRM
  candidates.
- OSRM settings:
  - timeout 3000 ms, snap radius 75 m, `approaches=curb`, never
    `fallback_speed`
  - demo URL `https://router.project-osrm.org`, throttled to 1 request/s
  - table cache 7 days
- Office hours (`Server/.env` and `.env.example` only):
  `[{"name":"office-morning","days":["SAT","SUN","MON","TUE","WED","THU"],"from":"08:00","to":"10:30","maxExtraMinutes":10,"maxExtraPercent":35},{"name":"office-evening","days":["SAT","SUN","MON","TUE","WED","THU"],"from":"17:00","to":"20:00","maxExtraMinutes":10,"maxExtraPercent":35}]`
- Dhaka time comes from `Intl` with `timeZone: 'Asia/Dhaka'`, never the
  server clock.
- **Capacity:** `CONSTANTS.VEHICLE_CAPACITY` only (CAR 3, CNG 2). A match
  never has more than 3 riders.
- **Never:**
  - mirror an OSRM cell
  - fall back to straight lines
  - request or draw route geometry
  - trust the client for seats, gender or coordinates
- **Style:** match the surrounding code (2-space indent, single quotes on the
  server, short "why" comments). zod v4 on the server, v3 in DriverApp.
- Server baseline before this work: 25 files, 267 tests passing.

## Review Focus

1. **The pool changes between search and join** (someone joins or leaves).
   Join gets `POOL_CHANGED`. The app refreshes the list and cancels the ride
   it created. Tests: Tasks 5, 7a, 12.
2. **Pools with no stored order** (created before the migration, or by the old
   server during rollout). Join, `/route`, stop progress and the fare use the
   default order. Tests: Tasks 5, 7b, 11.
3. **The driver taps out of order or twice.** Drop-off before pickup → 409
   `PICKUP_NOT_DONE`. A double tap keeps the first `done_at`. Tests: Tasks 5,
   11, 13.
4. **The server clock runs on UTC near a window edge.**
   - Sun 02:45 UTC = 08:45 Dhaka, inside the window.
   - Fri 09:00 Dhaka is outside.
   - 10:30 is outside (`to` is exclusive).

   Tests: Task 2.
5. **The demo OSRM server is slow.** 8 candidates at 1 request/s ≈ 8 s, still
   under the apps' 30 s timeout. The join then hits the cached table. Tests:
   Tasks 3, 6.

---

### Task 1: Matching and OSRM config

**Files:**
- Create: `Server/src/config/matching.ts`, which holds the zod schemas and
  parsers.
- Modify: `Server/src/config/env.ts`. Add
  `matching: parseMatchingConfig(process.env)` and
  `osrm: parseOsrmConfig(process.env, nodeEnv)`.
- Modify: `Server/.env.example`. Add a "MATCHING / OSRM" section listing every
  variable, with the office-hours example.
- Modify: `Server/.env`. Append `MATCH_TRAFFIC_WINDOWS=<value above>` with a
  shell append, so the secrets in the file are never read.
- Test: `Server/tests/unit/matchingConfig.test.ts`.

**Interfaces (produces):**
```ts
export type DayCode = 'SAT' | 'SUN' | 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI';
export interface TrafficWindow { name: string; days: DayCode[]; from: string; to: string; maxExtraMinutes?: number; maxExtraPercent?: number }
export interface MatchingConfig {
  maxExtraMinutes: number; maxExtraPercent: number; maxAddedDrivingPercent: number;
  trafficWindows: TrafficWindow[]; osrmScreenFactor: number; googleFinalists: number;
  trafficCheck: boolean; googleReuseSeconds: number; shortlistRing: number; osrmCandidates: number;
}
export interface OsrmConfig {
  carUrl: string; cngUrl: string; usingDemoServer: boolean; datasetVersion: string;
  timeoutMs: number; snapRadiusMeters: number; approach: 'curb' | 'unrestricted'; minIntervalMs: number;
}
export const OSRM_DEMO_URL = 'https://router.project-osrm.org';
export function parseMatchingConfig(env: Record<string, string | undefined>): MatchingConfig; // throws Error listing every bad variable
export function parseOsrmConfig(env: Record<string, string | undefined>, nodeEnv: string): OsrmConfig;
```

**Environment variables:**
- Matching:
  - `MATCH_MAX_EXTRA_MINUTES`, `MATCH_MAX_EXTRA_PERCENT`,
    `MATCH_MAX_ADDED_DRIVING_PERCENT`
  - `MATCH_TRAFFIC_WINDOWS`, `MATCH_OSRM_SCREEN_FACTOR`, `MATCH_TRAFFIC_CHECK`
  - `MATCH_GOOGLE_FINALISTS`, `MATCH_GOOGLE_REUSE_SECONDS`
  - `MATCH_SHORTLIST_RING`, `MATCH_OSRM_CANDIDATES`
- OSRM:
  - `OSRM_CAR_URL`, `OSRM_CNG_URL`, `OSRM_DATASET_VERSION`
  - `OSRM_TIMEOUT_MS`, `OSRM_SNAP_RADIUS_M`, `OSRM_APPROACH`,
    `OSRM_MIN_INTERVAL_MS`

**Validation rules:**
- Numbers are finite and ≥ 0. The screen factor is ≥ 1. The finalists and
  candidates counts are integers ≥ 1.
- Booleans are `true` or `false` only.
- Windows are valid JSON with `HH:MM` 24 h times, `from < to` and known days.
- The approach is `curb` or `unrestricted`.
- A missing car URL in production throws. Otherwise it means the demo URL with
  a default 1000 ms interval. The interval defaults to 0 for a custom URL.
- The CNG URL defaults to the car URL. The dataset version defaults to `demo`
  or `default`.

- [ ] **Step 1: Write the failing tests.**
  - Defaults when the env is empty.
  - Each bad value throws, and the message names its variable: `abc` minutes,
    factor 0.5, `maybe` traffic check, bad JSON, `FRIDAY`, `25:00`,
    `from >= to`.
  - The example windows parse.
  - Production without `OSRM_CAR_URL` throws.
  - CNG falls back to the car URL.
  - A custom URL gives interval 0.
- [ ] **Step 2:** `cd Server && npx vitest run tests/unit/matchingConfig.test.ts`
  fails because the module is missing.
- [ ] **Step 3:** Implement `matching.ts` and wire `env.ts`. Update
  `.env.example`. Append the window to `.env`.
- [ ] **Step 4:** The test passes, and so does `npx vitest run`.

### Task 2: Types and the insertion engine

**Files:**
- Create: `Server/src/types/matching.ts`. Export it from
  `Server/src/types/index.ts` (`export * from './matching'`).
- Create: `Server/src/utils/stopOrder.ts`.
- Test: `Server/tests/unit/stopOrder.test.ts`.

**Interfaces (produces):**
```ts
// types/matching.ts
export type RejectionReason = 'POOL_STATE_INVALID' | 'SEAT_UNAVAILABLE' | 'NO_ROAD_ROUTE' | 'INVALID_STOP_ORDER'
  | 'EXCESSIVE_RIDER_DELAY' | 'EXCESSIVE_ADDITIONAL_DRIVING' | 'ROUTING_UNAVAILABLE';
export type StopType = 'PICKUP' | 'DROPOFF';
export interface Stop { rideId: string; type: StopType }
export interface StoredStop { ride_id: string; type: StopType; done_at?: string }
export interface RiderTiming { rideId: string; soloDurationSeconds: number; pooledDurationSeconds: number; extraSeconds: number }
export interface MatchResult { poolId: string; valid: boolean; rejectionReason?: RejectionReason; stopOrder: Stop[];
  totalDistanceMeters: number; totalDurationSeconds: number; riders: RiderTiming[]; addedDrivingMeters: number; trafficChecked: boolean }
export interface LegTable { durations: (number | null)[][]; distances: (number | null)[][] } // directed [from][to], s / m
export interface TrafficLeg { durationSeconds: number; staticDurationSeconds: number; distanceMeters: number }

// utils/stopOrder.ts
export const NEW_RIDER_ID = 'NEW_RIDER';
export interface RiderPoints { rideId: string; pickup: number; dropoff: number } // indices into the table
export interface MatchRules { maxExtraSeconds: number; maxExtraPercent: number; maxAddedDrivingPercent: number }
export type RuleMode = 'screen' | 'traffic' | 'osrm-final';
export interface ResolvedRules { rules: MatchRules; ruleSet: string } // 'base' | window name, '+screen' suffix in screen mode
export interface OrderEvaluation { stops: Stop[]; legDurations: number[]; legDistances: number[];
  totalDurationSeconds: number; totalDistanceMeters: number; riders: RiderTiming[] }
export interface EngineResult { valid: boolean; rejectionReason?: RejectionReason; best: OrderEvaluation | null;
  addedDrivingMeters: number; baselineDistanceMeters: number }
export function enumerateOrders(rideIds: string[]): Stop[][];               // throws for > 3 riders
export function evaluateOrder(stops: Stop[], riders: RiderPoints[], table: LegTable): OrderEvaluation | null; // null = a null cell
export function passesDelayRule(t: RiderTiming, rules: MatchRules): boolean;
export function findBestOrder(existing: RiderPoints[], newRider: RiderPoints, table: LegTable, rules: MatchRules): EngineResult;
export function applyTraffic(evaluation: OrderEvaluation, googleLegs: TrafficLeg[], rules: MatchRules):
  { valid: boolean; riders: RiderTiming[]; totalDurationSeconds: number };
export function activeWindow(windows: TrafficWindow[], now: Date): TrafficWindow | null;
export function resolveRules(cfg: MatchingConfig, now: Date, mode: RuleMode): ResolvedRules;
export function compareMatches(a: MatchResult, b: MatchResult, newRiderId?: string): number;
export function isValidStopOrder(stops: Stop[], rideIds: string[]): boolean;
export function defaultStopOrder(members: Array<{ rideId: string; joinedAt: string }>): Stop[];
export function toStoredStops(stops: Stop[], idMap?: Record<string, string>): StoredStop[]; // maps NEW_RIDER_ID → real ride id
export function parseStoredStops(value: unknown): StoredStop[] | null;     // null when absent or malformed
```

**Rules** (spec, "Engine"):
- **Choosing an order:** the delay rule and added driving both apply. Pick the
  fastest order, then the shortest, then the lowest `stops` key string.
- **Baseline:** the fastest order of the existing riders, with no limits.
- **`applyTraffic`:**
  - ratio = Σ Google ÷ Σ OSRM legs along the order (1 if the OSRM total is 0)
  - solo = OSRM solo × ratio
  - pooled = Σ Google legs from pickup to drop-off
- **`compareMatches`:** added driving ↑, then max `extraSeconds` ↑, then the
  new rider's `pooledDurationSeconds` ↑, then `poolId`.

- [ ] **Step 1: Write the failing tests.**
  - **Order enumeration:** counts 1/6/90, with every pickup before its
    drop-off. 4 riders throws.
  - **Unroutable:** a null cell → `NO_ROAD_ROUTE`.
  - **Delay boundaries:**
    - solo 1200 s: allowed 300 s; extra 300 passes, 301 fails.
    - solo 2400 s: allowed 420 s (the minutes cap takes over); 420 passes,
      421 fails.
  - **Added driving:**
    - when the fastest delay-valid order breaks the added-driving rule, a
      slower valid order is chosen
    - when every order breaks it → `EXCESSIVE_ADDITIONAL_DRIVING`
  - **Directed table:** a one-way pair (A→B ≠ B→A) changes the best order.
  - **Pickup order:** the creator is not assumed first. The new rider's pickup
    can be first.
  - **Rules from config:** raising `maxExtraMinutes`, `maxExtraPercent` or
    `maxAddedDrivingPercent` flips a borderline pool.
  - **Rule modes:**
    - `resolveRules`: the screen scales the two time limits only.
    - `traffic` uses the window.
    - `osrm-final` ignores windows.
  - **Dhaka time:**
    - `2026-09-27T02:45:00Z` (Sunday) → office-morning.
    - `2026-10-02T03:00:00Z` (Friday 09:00 Dhaka) → base.
    - `2026-09-27T04:30:00Z` (10:30) → base.
  - **`applyTraffic`:** a pool that is valid on OSRM fails once the traffic
    minutes exceed the cap.
  - **Ranking:** `compareMatches` sorts in the stated key order.
  - **`isValidStopOrder`:** rejects a missing ride, a duplicate, a drop-off
    before its pickup, and an extra ride.
  - **`defaultStopOrder`:** pickups by `joinedAt`, then drop-offs.
- [ ] **Step 2:** `npx vitest run tests/unit/stopOrder.test.ts` fails.
- [ ] **Step 3:** Implement. Enumerate recursively with the precedence check,
  with no pruning heuristics.
- [ ] **Step 4:** The test passes, and so does `npx vitest run`.

### Task 3: OSRM table client

**Files:**
- Create: `Server/src/services/osrm.service.ts`.
- Test: `Server/tests/unit/osrm.service.test.ts`. Stub `global.fetch` and mock
  `unifiedCacheService`.

**Interfaces (produces):**
```ts
export class OsrmUnavailableError extends Error { readonly code = 'ROUTING_UNAVAILABLE' }
export class OsrmNoSegmentError extends Error { readonly code = 'NO_SEGMENT'; constructor(message: string, readonly coordinateIndex: number | null) }
export class OsrmService {
  constructor(cfg?: OsrmConfig)                                                    // defaults to config.osrm
  getTable(points: Location[], vehicleType: VehicleType): Promise<LegTable>
}
export const osrmService: OsrmService;
```

**Behaviour:**
- **Input:** 2–10 points, all finite and in range. Anything else throws.
- **Request:** `GET {car|cng url}/table/v1/driving/{lng,lat (6 dp);…}?annotations=duration,distance&approaches=curb;…&radiuses=75;…&generate_hints=false`.
- **Response `code`:**
  - `Ok` → return the matrices (null cells kept).
  - `NoSegment` → `OsrmNoSegmentError`, with the index parsed from
    `coordinate N`.
  - Any other code → `OsrmUnavailableError` (logged).
- **Failures:** a timeout (AbortController), network error, 5xx or 429 gets one
  retry after 250 ms, then `OsrmUnavailableError`.
- **Cache:** key
  `osrm:table:v1:{CAR|CNG}:{datasetVersion}:{approach}:{radius}:{lng,lat 5 dp;…}`
  in request order. TTL 604800 s. Successes only.
- **Throttle:** requests start at least `minIntervalMs` apart, through a
  promise chain.

- [ ] **Step 1: Write the failing tests.**
  - **Request:** the URL uses `lng,lat` order with `annotations`,
    `approaches=curb` ×n and `radiuses=75` ×n, and has no `fallback_speed`.
  - **Parsing:** null cells survive. `NoSegment` gives an index. A timeout
    retries once, then throws `OsrmUnavailableError` after 2 fetches.
  - **Cache:** a hit makes no fetch. Reversed points give a different key.
  - **Profile:** CNG uses `cngUrl`.
  - **Throttle:** with `minIntervalMs=1000` and fake timers, the second call
    waits.
- [ ] **Step 2:** It fails. **Step 3:** Implement. **Step 4:** It passes, and
  so does `npx vitest run`.

### Task 4: OSRM profiles, runbook, smoke test and recorded Dhaka tables

**Files:**
- Create: `Server/osrm/README.md`. The runbook covers:
  - the pinned image and version
  - the Geofabrik Bangladesh download and the MLD build per profile
  - two `osrm-routed` ports (car 5000, CNG 5001)
  - the env vars to set
  - a weekly cron rebuild, which bumps `OSRM_DATASET_VERSION` to the extract
    date
  - the smoke test after every rebuild
- Create: `Server/osrm/build.sh`, the Docker commands from the runbook.
- Create: `Server/osrm/profiles/ridepool-car.lua` and `ridepool-cng.lua`. They
  wrap upstream `car.lua` (`require('car')`) and:
  - set `properties.left_hand_driving = true`
  - raise `properties.u_turn_penalty` (60 s, with a comment on how to tune it)
  - set `result.is_startpoint = false` on `bridge=yes`, `layer>0` and
    `highway=motorway|motorway_link`
  - CNG only: skip ways with `motorcycle=no`
- Create: `Server/scripts/osrm-smoke.ts`, run with
  `npx ts-node scripts/osrm-smoke.ts [url]`. It runs three checks:
  - a west-side pin on a two-way north–south street is reached heading north
    (final `bearing_before` within 45° of 0)
  - leaving a stop toward a point behind it costs a turnaround
    (`curb` distance > 2 × `unrestricted`)
  - a pin under a flyover snaps to the road below (our build only)
- Create: `Server/scripts/record-osrm-fixtures.ts`, which writes
  `Server/tests/fixtures/osrm/dhaka-cases.json` (points, labels, durations,
  distances; `approaches=curb`).
- Test: `Server/tests/unit/dhakaCases.test.ts` replays the fixtures through
  `findBestOrder` with the base rules.

- [ ] **Step 1: Pin upstream.**
  1. Fetch the current osrm-backend release tag and its `profiles/car.lua` and
     `profiles/lib/way_handlers.lua`.
  2. Confirm the names the wrapper overrides: `setup()` returns
     `properties.left_hand_driving`, `properties.u_turn_penalty`, and
     `process_way(profile, way, result, relations)`.
  3. Pin the image tag in the README.
- [ ] **Step 2: Check the road tags.** Query Overpass for the Dhaka Elevated
  Expressway and BRT Line 3. Record their `highway`, `motorcycle`, `access`,
  `bus`/`psv` and `toll` tags in the README. If BRT Line 3 is car-routable,
  add an explicit skip for it in both profiles, with the OSM tag it keys on.
- [ ] **Step 3: Pick the smoke-test places.** Use `nearest` on the demo server
  to choose the two-way north–south street, the stop-behind point and the
  flyover. Write the script. Run the left-hand and turnaround checks against
  `https://router.project-osrm.org` and record the result in the README.
- [ ] **Step 4: Record the Dhaka cases.** Geocode the places with Nominatim, at
  most 1 request/s:
  - Mirpur 10, Gulshan 1, Karwan Bazar
  - Ibrahimpur, Banani, Farmgate
  - Rampura, Jamuna Future Park, Natun Bazar

  Record the three tables from the demo server into the fixture. The cases:
  - Mirpur 10 → Gulshan 1 joining Mirpur 10 → Karwan Bazar: expect reject.
  - Ibrahimpur → Farmgate joining Banani → Farmgate: expect reject.
  - A Natun Bazar pickup on Rampura → Jamuna Future Park: expect accept.
- [ ] **Step 5:** Write `dhakaCases.test.ts` with those three expectations and
  run it. If the recorded tables disagree, report it with the numbers. Don't
  tune the rules to force a pass.
- [ ] **Step 6:** `npx vitest run` passes. The Lua can't be built here (no
  Docker), so say so in the README.

### Task 5: Migration and PGlite check

**Files:**
- Create: `Server/supabase/migrations/20260927000100_pool_stop_order.sql`.
- The check is a PGlite script in the scratchpad and is not kept. Reuse the
  schema-verification-harness prelude: roles, `auth.users`, `auth.uid()`,
  the realtime publication, and a PostGIS stand-in with `extensions` absent.

- [ ] **Step 1: Write the migration.** Header comment: why it exists, the
  rollout order, the backend-only grants, and `extensions` in `search_path`
  because `calc_geography` fires on every pools/rides UPDATE.

```sql
ALTER TABLE public.pools ADD COLUMN stop_order JSONB;
COMMENT ON COLUMN public.pools.stop_order IS
  'Planned stops [{ride_id, type: PICKUP|DROPOFF, done_at?}]. Written by the backend on create, join and advance assignment; done_at by mark_pool_stop_done; a leaving rider''s stops are removed by trg_pool_members_drop_stops.';

-- Pools without an order: every pickup by join time, then every drop-off.
CREATE FUNCTION public.default_stop_order(p_pool_id UUID) RETURNS JSONB
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $fn$
  SELECT COALESCE(jsonb_agg(s.item ORDER BY s.phase, s.joined_at, s.ride_id), '[]'::jsonb)
  FROM (
    SELECT 1 AS phase, m.joined_at, m.ride_id, jsonb_build_object('ride_id', m.ride_id, 'type', 'PICKUP') AS item
    FROM pool_members m WHERE m.pool_id = p_pool_id AND m.left_at IS NULL
    UNION ALL
    SELECT 2, m.joined_at, m.ride_id, jsonb_build_object('ride_id', m.ride_id, 'type', 'DROPOFF')
    FROM pool_members m WHERE m.pool_id = p_pool_id AND m.left_at IS NULL
  ) s;
$fn$;

-- Keeps only the two fields the backend owns.
CREATE FUNCTION public.clean_stop_order(p_stop_order JSONB) RETURNS JSONB
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $fn$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('ride_id', t.item->>'ride_id', 'type', t.item->>'type') ORDER BY t.ord), '[]'::jsonb)
  FROM jsonb_array_elements(p_stop_order) WITH ORDINALITY AS t(item, ord);
$fn$;

-- True when the order lists exactly p_ride_ids, each pickup once and before its single drop-off.
CREATE FUNCTION public.stop_order_matches(p_stop_order JSONB, p_ride_ids UUID[]) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $fn$
DECLARE
  v_item JSONB; v_ride UUID; v_picked UUID[] := '{}'; v_dropped UUID[] := '{}';
  v_wanted INTEGER := COALESCE(cardinality(p_ride_ids), 0);
BEGIN
  IF p_stop_order IS NULL OR jsonb_typeof(p_stop_order) IS DISTINCT FROM 'array' OR v_wanted = 0 THEN RETURN FALSE; END IF;
  IF (SELECT COUNT(DISTINCT r) FROM unnest(p_ride_ids) AS r) <> v_wanted THEN RETURN FALSE; END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_stop_order) LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object'
       OR COALESCE(v_item->>'ride_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN FALSE;
    END IF;
    v_ride := (v_item->>'ride_id')::uuid;
    IF NOT (v_ride = ANY (p_ride_ids)) THEN RETURN FALSE; END IF;
    IF v_item->>'type' = 'PICKUP' THEN
      IF v_ride = ANY (v_picked) THEN RETURN FALSE; END IF;
      v_picked := array_append(v_picked, v_ride);
    ELSIF v_item->>'type' = 'DROPOFF' THEN
      IF NOT (v_ride = ANY (v_picked)) OR v_ride = ANY (v_dropped) THEN RETURN FALSE; END IF;
      v_dropped := array_append(v_dropped, v_ride);
    ELSE
      RETURN FALSE;
    END IF;
  END LOOP;
  RETURN cardinality(v_picked) = v_wanted AND cardinality(v_dropped) = v_wanted;
END;
$fn$;

UPDATE public.pools SET stop_order = public.default_stop_order(id)
WHERE stop_order IS NULL AND deleted_at IS NULL
  AND status IN ('SCHEDULED','WAITING_FOR_RIDERS','WAITING_FOR_DRIVER','DRIVER_ASSIGNED','READY_TO_START','STARTED');

DROP FUNCTION IF EXISTS public.atomic_join_pool(uuid, uuid, uuid);
CREATE FUNCTION public.atomic_join_pool(
  p_pool_id UUID, p_user_id UUID, p_ride_id UUID, p_stop_order JSONB, p_join_window_seconds INTEGER
) RETURNS JSON AS $fn$
DECLARE
  v_pool RECORD; v_ride RECORD; v_member_id UUID; v_new_count INTEGER; v_user_gender TEXT;
  v_now TIMESTAMPTZ := NOW(); v_join_type TEXT := 'MATCHED'; v_confirmed_at TIMESTAMPTZ := NULL;
  v_ride_ids UUID[]; v_order JSONB;
BEGIN
  IF p_join_window_seconds IS NULL OR p_join_window_seconds <= 0 THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: p_join_window_seconds must be positive';
  END IF;
  SELECT * INTO v_pool FROM pools WHERE id = p_pool_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POOL_NOT_FOUND: Pool does not exist'; END IF;
  IF v_pool.status NOT IN ('WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER', 'SCHEDULED') THEN
    RAISE EXCEPTION 'POOL_NO_LONGER_JOINABLE: Pool is no longer accepting riders';
  END IF;
  IF v_pool.is_advance THEN
    IF v_pool.active_range_start_at IS NULL OR v_now < v_pool.active_range_start_at OR v_now >= v_pool.scheduled_pickup_at THEN
      RAISE EXCEPTION 'POOL_NO_LONGER_ACTIVE: Advance pool is outside its active pickup range';
    END IF;
    v_join_type := 'BACKFILL';
    v_confirmed_at := v_now;
  ELSIF v_pool.status = 'WAITING_FOR_RIDERS'
        AND v_now >= v_pool.created_at + make_interval(secs => p_join_window_seconds) THEN
    RAISE EXCEPTION 'POOL_NO_LONGER_JOINABLE: The pool''s search window has closed';
  END IF;
  IF v_pool.current_passengers >= v_pool.max_passengers THEN
    RAISE EXCEPTION 'POOL_FULL: Pool has reached maximum capacity';
  END IF;
  IF EXISTS (SELECT 1 FROM pool_members WHERE pool_id = p_pool_id AND user_id = p_user_id AND left_at IS NULL) THEN
    RAISE EXCEPTION 'ALREADY_IN_POOL: User is already in this pool';
  END IF;
  SELECT user_id, vehicle_type, pool_id INTO v_ride FROM rides WHERE id = p_ride_id FOR UPDATE;
  IF NOT FOUND OR v_ride.user_id IS DISTINCT FROM p_user_id OR v_ride.pool_id IS NOT NULL THEN
    RAISE EXCEPTION 'RIDE_NOT_AVAILABLE: Ride does not belong to the user or is already in a pool';
  END IF;
  IF v_ride.vehicle_type IS DISTINCT FROM v_pool.vehicle_type THEN
    RAISE EXCEPTION 'VEHICLE_TYPE_MISMATCH: The ride needs a different vehicle';
  END IF;
  IF v_pool.gender_restriction = 'FEMALE_ONLY' THEN
    SELECT gender INTO v_user_gender FROM users WHERE id = p_user_id;
    IF v_user_gender IS DISTINCT FROM 'FEMALE' THEN
      RAISE EXCEPTION 'GENDER_NOT_COMPATIBLE: Pool is restricted to female riders';
    END IF;
  END IF;
  SELECT array_agg(ride_id) INTO v_ride_ids FROM pool_members WHERE pool_id = p_pool_id AND left_at IS NULL;
  IF NOT public.stop_order_matches(p_stop_order, COALESCE(v_ride_ids, '{}') || p_ride_id) THEN
    RAISE EXCEPTION 'POOL_CHANGED: The pool changed while you were joining';
  END IF;
  v_order := public.clean_stop_order(p_stop_order);
  v_member_id := gen_random_uuid();
  v_new_count := v_pool.current_passengers + 1;
  INSERT INTO pool_members (id, pool_id, user_id, ride_id, join_type, joined_at, confirmed_at)
  VALUES (v_member_id, p_pool_id, p_user_id, p_ride_id, v_join_type, v_now, v_confirmed_at);
  UPDATE pools
  SET current_passengers = v_new_count, stop_order = v_order,
      status = CASE WHEN is_advance THEN status WHEN v_new_count >= max_passengers THEN 'WAITING_FOR_DRIVER'::text ELSE status END,
      updated_at = v_now
  WHERE id = p_pool_id;
  UPDATE rides SET pool_id = p_pool_id, status = 'WAITING_FOR_DRIVER', updated_at = v_now WHERE id = p_ride_id;
  RETURN json_build_object('success', true, 'member_id', v_member_id, 'current_passengers', v_new_count,
    'pool_status', CASE WHEN v_pool.is_advance THEN v_pool.status
                        WHEN v_new_count >= v_pool.max_passengers THEN 'WAITING_FOR_DRIVER' ELSE v_pool.status END,
    'stop_order', v_order);
END;
$fn$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp;
```

  In the same file, also add:
  - **`atomic_assign_advance_booking`, 8 arguments.** Drop the 7-argument
    version. Copy its body exactly, with two additions:
    - a new last parameter `p_stop_order JSONB`
    - after the window check, the same `v_ride_ids` / `stop_order_matches` →
      `POOL_CHANGED` check, and `stop_order = public.clean_stop_order(p_stop_order)`
      in its UPDATE
  - **The leave trigger:**
    - `drop_left_member_stops()`: SECURITY DEFINER, same `search_path`.
      `UPDATE pools SET stop_order = (SELECT COALESCE(jsonb_agg(t.item ORDER BY t.ord), '[]') FROM jsonb_array_elements(stop_order) WITH ORDINALITY t(item, ord) WHERE t.item->>'ride_id' IS DISTINCT FROM NEW.ride_id::text) WHERE id = NEW.pool_id AND stop_order IS NOT NULL`.
    - `CREATE TRIGGER trg_pool_members_drop_stops AFTER UPDATE OF left_at ON public.pool_members FOR EACH ROW WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL) EXECUTE FUNCTION public.drop_left_member_stops();`
  - **`mark_pool_stop_done(p_pool_id UUID, p_driver_id UUID, p_ride_id UUID, p_type TEXT) RETURNS JSON`**
    (SECURITY DEFINER, same `search_path`):
    1. `p_type` must be PICKUP or DROPOFF, otherwise `INVALID_STOP`.
    2. Lock the pool `WHERE id AND driver_id = p_driver_id AND deleted_at IS NULL`,
       otherwise `POOL_NOT_FOUND`. The status must be READY_TO_START or STARTED,
       otherwise `POOL_NOT_ACTIVE`. The ride must be an active member,
       otherwise `STOP_NOT_FOUND`.
    3. `v_order := COALESCE(stop_order, default_stop_order(id))`. The stop must
       exist in it, otherwise `STOP_NOT_FOUND`. A DROPOFF needs its PICKUP
       item to have `done_at`, otherwise `PICKUP_NOT_DONE`.
    4. Set `done_at = now()` only when it is missing.
    5. A PICKUP on READY_TO_START sets `status = 'STARTED'` and `started_at`.
    6. Set the ride to IN_PROGRESS (+`started_at`) or COMPLETED
       (+`completed_at`), unless it is already there or CANCELLED.
    7. Return `{success, pool_status, stop_order}`.
  - **Grants:**
    - `REVOKE ALL … FROM PUBLIC, anon, authenticated` on the three helpers
      and `mark_pool_stop_done`, the new `atomic_join_pool`, the new
      `atomic_assign_advance_booking`, `atomic_leave_pool(uuid, uuid)`,
      `atomic_accept_pool(uuid, uuid, uuid)` and
      `atomic_confirm_advance_member(uuid, uuid)`.
    - `GRANT EXECUTE … TO service_role` on the six callable ones.
- [ ] **Step 2: Check the migration in PGlite.** Apply every migration in
  order, then assert:
  1. **Signatures:** the old signatures are gone and exactly one of each new
     one exists.
  2. **Join:** a correct order saves `{ride_id,type}` only. A missing member,
     an extra ride, a drop-off before its pickup, a duplicate, or `ride_id`
     `"x"` or null each give `POOL_CHANGED`.
  3. **Join window:** a WAITING_FOR_RIDERS instant pool older than the window
     gives `POOL_NO_LONGER_JOINABLE`. A WAITING_FOR_DRIVER pool of the same
     age joins.
  4. **Ride checks:** another user's ride, or a ride already in a pool, gives
     `RIDE_NOT_AVAILABLE`. A CNG ride into a CAR pool gives
     `VEHICLE_TYPE_MISMATCH`.
  5. **Leave trigger:** `atomic_leave_pool` and a plain `UPDATE pool_members SET left_at`
     both remove exactly that ride's two stops. The other stops keep their
     order and `done_at`.
  6. **`mark_pool_stop_done`:**
     - wrong driver → `POOL_NOT_FOUND`
     - drop-off first → `PICKUP_NOT_DONE`
     - first pickup → STARTED + `started_at` + ride IN_PROGRESS
     - a repeat keeps the first `done_at`
     - a drop-off → ride COMPLETED
     - a NULL order uses the default
  7. **Backfill:** an active pool with NULL gets the default order. A COMPLETED
     pool stays NULL.
  8. **Advance:** a bad order gives `POOL_CHANGED`. A good one is saved.
  9. **Grants:** `has_function_privilege` is false for anon and authenticated
     on every listed function, and true for service_role on the six callable
     ones.

  Expected: all pass.

### Task 6: Search on the engine

**Files:**
- Modify: `Server/src/services/poolMatching.service.ts`. Rewrite it as the
  orchestrator:
  - Keep `isAdvancePoolJoinableNow`.
  - Delete `findMatchingPools`, the scoring, `calculateRouteOverlapPercentage`,
    `findNearbyDrivers`, `getScoreExplanation` and `filterExistingPoolIds`.
  - Keep `isRideCompatibleWithPool` until Task 10. Mark it deprecated and
    have no new callers.
- Modify: `Server/src/controllers/pool.controller.ts` (`searchPools`) and
  `Server/src/controllers/ride.controller.ts` (`requestRide` only inserts the
  ride and returns `{ success, data: ride, message, timestamp }`).
- Test: rewrite `Server/tests/unit/poolMatching.service.test.ts`. Create
  `Server/tests/unit/rideRequest.controller.test.ts`.

**Interfaces (produces):**
```ts
export interface MatchMember { rideId: string; userId: string; joinedAt: string; pickup: Location; dropoff: Location;
  pickupAddress?: string | null; dropoffAddress?: string | null }
export interface MatchCandidate { pool: Pool; members: MatchMember[] }
export interface RiderTrip { rideId: string; pickup: Location; dropoff: Location } // rideId = NEW_RIDER_ID in search/preview
export type GoogleMode = 'off' | 'reuse-only' | 'fetch';
export interface PoolMatchOutcome { result: MatchResult; ruleSet: string;
  osrmTotals: { distanceMeters: number; durationSeconds: number } | null;
  osrmLegSeconds: number[]; googleLegSeconds: number[] | null }
export interface PoolMatchSummary { poolId: string; isAdvance: boolean; scheduledPickupAt?: string;
  currentPassengers: number; maxPassengers: number; seatsLeft: number; yourExtraMinutes: number;
  yourTripMinutes: number; yourPickupStop: number; stopCount: number; trafficChecked: boolean }
export interface PoolSearchInput { userId: string; pickup: Location; dropoff: Location; vehicleType: VehicleType; genderRestriction: GenderPreference }
export interface EnhancedPoolSearchResponse { matches: PoolMatchSummary[]; alternatives: AlternativeSuggestion[];
  analytics: PoolSearchAnalytics; metadata: PoolSearchMetadata; hasMatches: boolean; totalPoolsFound: number; routingUnavailable: boolean }
export class PinNotRoutableError extends Error { readonly code = 'PIN_NOT_ROUTABLE' }
export class InvalidCoordinatesError extends Error { readonly code = 'INVALID_COORDINATES' }
// PoolMatchingService methods:
isWithinSearchWindow(pool: Pick<Pool, 'is_advance' | 'status' | 'created_at'>, now?: Date): boolean
searchPools(input: PoolSearchInput): Promise<EnhancedPoolSearchResponse>
loadCandidate(poolId: string): Promise<MatchCandidate | null>      // pool + active members' rides via supabaseAdmin
shortlist(candidates: MatchCandidate[], pickup: Location, dropoff: Location): MatchCandidate[]
matchPool(candidate: MatchCandidate, rider: RiderTrip, opts: { now?: Date; google: GoogleMode }): Promise<PoolMatchOutcome>
// throws OsrmUnavailableError, PinNotRoutableError (NoSegment on the rider's points), InvalidCoordinatesError
```

**Behaviour:**
- **Candidate query** (one `supabaseAdmin` call, members and rides embedded):
  - DB filters: vehicle, discoverable statuses, `deleted_at IS NULL`,
    `current_passengers > 0`, not the creator, not the driver.
  - In memory: seats, `filterByLiveness`, gender both ways, the user not
    already a member.
- **Points:** members sorted by `joinedAt`, pickup then drop-off, then the
  rider.
- **Search sequence:**
  1. Shortlist, then OSRM tables with at most 4 in flight.
  2. `matchPool(google: 'off')` on the screen rules. Task 8 adds the Google
     finalist step, so until then finals use `osrm-final`.
  3. Rank with `compareMatches` and keep the top `googleFinalists`.
- **Analytics:** `incompatibleReasons: Record<RejectionReason, number>`.
- **Logging:** one `logger.info('[Match] search', {...})` with the prompt §16
  fields and no coordinates or ids.
- **Controller:** `PinNotRoutableError` → 422 `PIN_NOT_ROUTABLE`.
  `InvalidCoordinatesError` → 400. The response adds `routing_unavailable`.

- [ ] **Step 1: Write the failing tests.** Stub the Supabase builder with the
  `vi.hoisted` pattern from `advanceDispatch.service.test.ts`, and mock
  `osrmService.getTable`.
  - **Filters:** the query calls `.is('deleted_at', null)`. The 40 s-expired,
    full, creator, already-member and gender-mismatch cases are excluded.
  - **Shortlist:** a Farmgate rider on a Mirpur 10 → Motijheel pool is kept.
    An Uttara-only trip is dropped. The cap holds at `osrmCandidates`.
  - **OSRM calls:** one per candidate, with the member points first.
  - **Failures:**
    - a null cell → `NO_ROAD_ROUTE`
    - OSRM down → `routingUnavailable` with no matches
    - NoSegment on the rider → `PinNotRoutableError`
    - NoSegment on a member → that pool is `NO_ROAD_ROUTE`
    - NaN coordinates → `InvalidCoordinatesError` with no OSRM call
  - **Output:** ranking is by added driving. The summary fields are right.
    The log line has the §16 keys and no lat/lng or user id.
  - **Ride request:** `requestRide` never calls the matcher.
- [ ] **Step 2:** It fails. **Step 3:** Implement. **Step 4:** It passes. Also
  run `npx vitest run` and `npm run build`.

### Task 7a: Join, create and fare on the stored order

**Files:**
- Modify: `Server/src/controllers/pool.controller.ts`:
  - `createPool` inserts `stop_order` for the creator's ride once the ride
    exists.
  - `joinPool` is rewritten.
  - `JOIN_REJECTIONS` gains `POOL_CHANGED` ("The pool changed while you were
    joining. Pick a pool again."), `VEHICLE_TYPE_MISMATCH` and
    `RIDE_NOT_AVAILABLE`.
- Modify: `Server/src/services/rideEstimation.service.ts`:
  - `recalculatePoolFare(members, vehicleType, route: { distanceKm: number; durationMinutes: number })`
    keeps the formula.
  - Delete `calculateOptimizedPoolRoute`, `orderStopsOptimally` and
    `calculateSingleMemberRoute`.
- Modify: `Server/src/services/smartRoute.service.ts`. Rewrite it as the
  stored-route reader (Task 7b adds the rest):
  `routeTotals(poolId): Promise<{ distanceKm; durationMinutes } | null>` runs
  OSRM along the stored or default order and returns null on OSRM failure.
- Modify every fare caller to pass totals:
  - join: the match's `osrmTotals`
  - leave and `GET /fare`: `smartRouteService.routeTotals` (skip on null)
  - `advanceBooking.refreshPoolFare` and `priyoSathi.controller`:
    `routeTotals`, until Tasks 9 and 10
- Test: `Server/tests/unit/joinPool.controller.test.ts` and
  `fare.service.test.ts` (update).

**Join sequence:**
1. Check auth and the cooldown (unchanged).
2. Load the ride, owned and INSTANT.
3. `loadCandidate(poolId)`.
4. Filters:
   - the status is joinable
   - `isAdvancePoolJoinableNow`
   - `isWithinSearchWindow` → 400 `POOL_NO_LONGER_JOINABLE`
   - seats → `POOL_FULL`
   - vehicle → `VEHICLE_TYPE_MISMATCH`
   - FEMALE_ONLY needs a FEMALE profile via `resolveGenderRestriction`
5. `matchPool(google: 'fetch')`:
   - invalid → 400 `ROUTE_NOT_COMPATIBLE` + `reason`
   - `OsrmUnavailableError` → 503 `ROUTING_UNAVAILABLE`
6. Call the RPC with `p_stop_order = toStoredStops(stopOrder, { [NEW_RIDER_ID]: ride.id })`
   and `p_join_window_seconds = SEARCH_TIMING.TOTAL_SECONDS`.
7. Map the error codes through `JOIN_REJECTIONS`.
8. Recalculate the fare from the match totals, then the existing MATCHED
   update, notifications and `handleMemberJoined`.
9. Response: `{ pool_id, member_id, fare_per_person, current_passengers, stop_order, your_extra_minutes, traffic_checked }`.
10. One `'[Match] join'` log line, including `final_join_conflicts`.

- [ ] **Step 1: Write the failing tests.**
  - **RPC call:** it receives the mapped order and the 40 s window.
  - **Error codes:** `POOL_CHANGED` from the RPC → 400 with code
    `POOL_CHANGED`. A 41 s-old WAITING_FOR_RIDERS pool → 400 before any OSRM
    call. A vehicle mismatch → 400. An invalid match → 400
    `ROUTE_NOT_COMPATIBLE` with `reason`. OSRM down → 503.
  - **Fare:** it uses the match totals, with no Google call.
  - **Create:** it writes `[{ride_id, PICKUP}, {ride_id, DROPOFF}]`.
- [ ] **Step 2:** It fails. **Step 3:** Implement. **Step 4:** It passes, plus
  `npx vitest run` and `npm run build`.

### Task 7b: Route, preview and the timer on the stored order

**Files:**
- Modify: `Server/src/services/smartRoute.service.ts`. Add
  `getStoredRoute(poolId, viewerId, opts?: { withTotals?: boolean }): Promise<StoredRoute | null>`
  and move `extractLocationName` here from `pool.controller.ts` (exported).
  Delete the matrix, geometry, caches and `clearPoolRoute`.
- Modify: `pool.controller.ts`:
  - `GET /:poolId/route` → `getStoredRoute`. Members and the driver only,
    otherwise 403 `NOT_MEMBER`.
  - `previewPool` → `loadCandidate` + `matchPool(google: 'reuse-only')` +
    `recalculatePoolFare` on members plus the viewer. Response:
    `{ poolId, memberCount, userEstimate: { fare, savings, durationMinutes, distanceKm, extraMinutes }, stops: PreviewStop[], trafficChecked }`.
  - `leavePool` loses its route precalculation.
  - Delete `getCombinedRoute` and `updateCombinedRoute`, and their routes in
    `pool.routes.ts`.
- Modify: `Server/src/services/lookupTime.service.ts`:
  - Stop writing `extended_*`.
  - Delete the route precalculation.
  - `startLookupTimer(poolId, createdAt?: Date)` arms the remaining time.
  - Add `recoverTimers(): Promise<number>`. It resolves expired pools
    (transition or cancel) and re-arms live ones.
  - Call `recoverTimers` from `app.ts` `startServer` next to
    `advanceSchedulerService.start()`.
- Modify: `Server/src/services/advanceDispatch.service.ts`. Delete
  `precalculateRoute` and its calls.
- Test: rewrite `smartRoute.service.test.ts`. Update
  `lookupTime.service.test.ts` (recovery) and `advanceDispatch.service.test.ts`.

**Types (produces):**
```ts
export interface RouteStop { order: number; rideId: string; userId: string; type: StopType; name: string;
  address: string | null; location: Location; done: boolean; isCurrentUser: boolean }
export interface StoredRoute { poolId: string; poolStatus: PoolStatus; stops: RouteStop[];
  nextStopOrder: number | null; totals: { distanceKm: number; durationMinutes: number } | null }
export type PreviewStop = Omit<RouteStop, 'done'>;
```

- [ ] **Step 1: Write the failing tests.**
  - **Stored route:**
    - stops follow the stored order, with done flags and `nextStopOrder`
    - a NULL order uses the default
    - totals are null when OSRM fails
    - a non-member gets 403
  - **Preview:** makes no Google call when nothing is cached.
  - **Timer recovery:** an expired pool with 1 rider is cancelled. Expired
    with 2 riders → WAITING_FOR_DRIVER. A 10 s-old pool is re-armed for 20 s.
  - **Dispatch:** `advanceDispatch` has no smartRoute calls.
- [ ] **Step 2:** It fails. **Step 3:** Implement. **Step 4:** It passes, plus
  `npx vitest run` and `npm run build`.

### Task 8: Google traffic check for finalists

**Files:**
- Modify: `Server/src/services/googleMaps.service.ts`:
  - Add `computeLegDurations(orderedStops: Location[]): Promise<TrafficLeg[] | null>`
    and `isTrafficCheckAvailable(): boolean` (key present and not backing
    off).
  - Delete `computeTrafficRouteMatrix`, `computeFixedOrderTrafficRoute` and
    `shouldRefreshDegradedRoute`, and fix any health-controller use.
- Modify: `Server/src/services/poolMatching.service.ts`. The finalize step
  uses Google in `fetch` and `reuse-only` modes. Search sends only the top
  `googleFinalists`, in parallel.
- Modify: `Server/src/controllers/ride.controller.ts`. `/rides/estimate` stops
  returning `route.encoded` and `route.coordinates`, and keeps `summary` and
  `selectedReason`.
- Test: `googleMaps.routes.test.ts` (update: no polyline assertions) and
  `poolMatching.service.test.ts` (add).

**Request:**
`POST https://routes.googleapis.com/directions/v2:computeRoutes`
- Header: `X-Goog-FieldMask: routes.legs.duration,routes.legs.staticDuration,routes.legs.distanceMeters`.
- Body: `{ origin, destination, intermediates, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', computeAlternativeRoutes: false }`.
- Each waypoint:
  `{ location: { latLng: { latitude, longitude } }, sideOfRoad: true, vehicleStopover: true }`.
- Parse the `"123s"` durations.
- A legs count ≠ stops − 1, a non-2xx response, or a network error → null,
  recorded through `recordRoutesApiFailure`.

**Cache:**
- Key: `match:google:v1:{poolId}:{sorted member ride ids}:{pickup 5dp}:{dropoff 5dp}`.
- Value: `{ stopKey, legs }`. TTL `googleReuseSeconds`.
- Reused only when `stopKey` equals the current best order's key.

- [ ] **Step 0:** Confirm `sideOfRoad`, `vehicleStopover`, `TRAFFIC_AWARE`
  and the field-mask names in the current Routes API reference (Context7 or
  the Google docs).
- [ ] **Step 1: Write the failing tests.**
  - **Request:** one request per finalist, TRAFFIC_AWARE, no polyline in the
    mask, and `sideOfRoad`/`vehicleStopover` on every waypoint.
  - **Failures:** a 403 → `trafficChecked: false` with the base limits, and a
    second search makes no call during back-off. A frozen order that fails in
    traffic → `EXCESSIVE_RIDER_DELAY`.
  - **Reuse:** join reuses a cached result younger than 180 s for the same
    order and fetches otherwise. `MATCH_TRAFFIC_CHECK=false` makes no call.
- [ ] **Step 2:** It fails. **Step 3:** Implement. **Step 4:** It passes, plus
  `npx vitest run` and `npm run build`.

### Task 9: Advance auto-assign on the engine

**Files:**
- Modify: `Server/src/services/advanceBooking.service.ts`:
  - `findCandidatePools` keeps its time, status and gender query and drops
    the creator-only H3 filters. It embeds members and rides, then runs
    `shortlist` and `matchPool(google: 'off')`. It ranks by
    `addedDrivingMeters`, then time gap, then pool id, and returns the
    outcomes.
  - `assignToPool` passes `p_stop_order`.
  - `createPoolForBooking` writes the creator's stops.
  - `refreshPoolFare` uses the outcome's `osrmTotals`.
- Test: update `advanceBooking.service.test.ts`.

- [ ] **Step 1: Write the failing tests.**
  - The candidate that adds the least driving wins.
  - A pool that breaks the delay rule is skipped.
  - The RPC receives the order with the real ride id.
  - OSRM down → a new pool is created, and the booking is never lost.
- [ ] **Step 2:** It fails. **Step 3:** Implement. **Step 4:** It passes, plus
  `npx vitest run` and `npm run build`.

### Task 10: Priyo Sathi on the engine

**Files:**
- Modify: `Server/src/services/priyoSathi.service.ts`.
  `isCompanionEligibleForInvite(userId, companionId, poolId)`:
  1. `loadCandidate`.
  2. The companion's trip from `getCompanionLocation`.
  3. FEMALE_ONLY needs a FEMALE profile.
  4. `matchPool(google: 'off')`. The companion is eligible when the match is
     valid. OSRM down → not eligible, with reason "Routing is unavailable".
- Modify: `Server/src/controllers/priyoSathi.controller.ts`:
  - `inviteToRide` passes `poolId`.
  - `acceptRideInvite`:
    1. Validate the body with a zod schema (coerced numbers in range).
    2. Gender comes from `resolveGenderRestriction`.
    3. Apply the join filters, then `matchPool(google: 'fetch')`.
    4. Insert the ride only after the match passes.
    5. Call the RPC with the order. Delete the ride on RPC error. Map
       `JOIN_REJECTIONS`.
    6. The fare comes from the match totals.
- Modify: `Server/src/services/poolMatching.service.ts`. Delete
  `isRideCompatibleWithPool`, which now has no callers.
- Test: create `Server/tests/unit/priyoSathi.matching.test.ts`.

- [ ] **Step 1: Write the failing tests.**
  - **Invite eligibility:** uses the engine, so a nearby friend with a bad
    detour is not eligible.
  - **Accept:**
    - `gender_restriction: 'FEMALE_ONLY'` from a MALE profile is ignored.
    - NaN coordinates → 400.
    - A failing match creates no ride.
    - An RPC `POOL_CHANGED` deletes the ride and returns 400 `POOL_CHANGED`.
- [ ] **Step 2:** It fails. **Step 3:** Implement. **Step 4:** It passes, plus
  `npx vitest run` and `npm run build`.

### Task 11: Stop progress and next-stop navigation (server)

**Files:**
- Modify: `Server/src/controllers/driver.controller.ts`:
  - **`markPickup` / `markDropoff`:**
    1. Find the driver's READY_TO_START/STARTED pool, otherwise 404
       `NO_ACTIVE_POOL`.
    2. Find the active member with `user_id = passengerId`, otherwise 404
       `RIDE_NOT_FOUND`.
    3. Call the RPC `mark_pool_stop_done`. `PICKUP_NOT_DONE` → 409.
    4. Respond with
       `{ passenger_id, ride_id, status: 'PICKED_UP'|'DROPPED_OFF', pool_status, next_stop: RouteStop | null, all_passengers_dropped }`.
  - **`startRide`:** sets the pool to STARTED only.
  - **`acceptPool`:** `navigation_url` = the next-stop link of the stored
    order's first stop, replacing "nearest pickup".
- Modify: `Server/src/services/googleMaps.service.ts`:
  - `buildNextStopLinks(stop: Location): { universal: string; android: string }`:
    universal is
    `https://www.google.com/maps/dir/?api=1&destination=LAT,LNG&travelmode=driving&dir_action=navigate`,
    android is `google.navigation:q=LAT,LNG&mode=d`.
  - `buildWholeTripLink(remaining: Location[]): string | null`: no origin;
    the last stop is the destination and at most 9 waypoints.
  - `buildOverviewLink(remaining: Location[]): string | null`: origin = the
    first remaining stop.
  - Delete the old builders.
- Modify: `pool.controller.ts` `getNavigationDeepLink`. Response:
  `{ poolId, nextStop, links: { nextStop, wholeTrip, overview }, navigationUrl, platformLinks, orderedStops }`,
  where `navigationUrl` and `platformLinks` = the next stop (old builds), or
  the overview when every stop is done.
- Test: create `Server/tests/unit/stopProgress.controller.test.ts` and
  `navigationLinks.test.ts`.

- [ ] **Step 1: Write the failing tests.**
  - **Next-stop link:** no `origin=`, has `dir_action=navigate`, and has the
    Android intent.
  - **Whole-trip link:** no origin, stops in stored order, capped at 9
    waypoints.
  - **Pickup:** calls the RPC with the ride id, and the response has the next
    stop.
  - **Errors:** 409 on `PICKUP_NOT_DONE`. 404 when the driver has no active
    pool.
  - **`startRide`:** doesn't touch rides.
- [ ] **Step 2:** It fails. **Step 3:** Implement. **Step 4:** It passes, plus
  `npx vitest run` and `npm run build`.

### Task 12: Rider app (CarPoolApp)

**Files:**
- Modify: `types/index.ts`. Mirror `RejectionReason`, `StopType`, `Stop`,
  `MatchResult`, `RouteStop`, `StoredRoute`, `PoolMatchSummary`.
- Modify: `services/pool.service.ts`:
  - `PoolSearchResult.pools: PoolMatchSummary[]` plus `routing_unavailable`.
  - Preview and navigation types as served.
  - `getPoolRoute(poolId): StoredRoute`.
  - Delete the combined-route types and calls.
- Modify: `config/api.config.ts`. Delete `COMBINED_ROUTE` and
  `UPDATE_COMBINED_ROUTE`.
- Modify: `hooks/usePools.ts`. `joinPool` returns `{ success: false, error, code }`
  (code from `ApiError.data.error.code`).
- Modify: `components/AvailablePoolCard.tsx`:
  - The header shows "N seats left".
  - The stats row shows "+N min" (your extra time), "Nth" (your pickup stop)
    and "N min" (your trip).
  - "No live traffic" when `!trafficChecked`.
  - Delete the score, Route Match, Distance and Detour, plus the creator
    pickup/drop-off rows.
- Modify: `components/RideConfirmation.tsx`:
  - Pass no route props to the map.
  - Map pins come from preview stops.
  - On join failure, cancel the new ride with `rideService.cancelRide`. On
    `POOL_CHANGED` or `ROUTE_NOT_COMPATIBLE`, show an alert and re-search.
- Create: `components/StopMarker.tsx`, a numbered badge that works like
  `DriverMarker`, with `tracksViewChanges` until drawn.
- Modify: `components/GoogleMapView.tsx`:
  - Delete Polyline, `routePolyline`, `routeCoordinates` and the decoder.
  - A marker with a `label` renders `StopMarker`.
- Modify: `hooks/useCombinedRoute.ts`:
  - Returns `{ route: StoredRoute | null, loading, error }`.
  - Fetches `/route` on status or `updated_at` changes in the route statuses.
  - No geometry retry.
- Modify: `components/TripProgress.tsx`:
  - Numbered pins from `route.stops`, with done stops dimmed.
  - The "Smart Route" card becomes a "Stops" list with ticks and a "You" tag.
  - The button "View stops in Google Maps" opens `links.overview`.
  - The ETA badge uses `route.totals` when present, otherwise it is hidden.
- Test: update `__tests__/GoogleMapView.native.test.tsx`,
  `RideConfirmation.test.tsx` and `useCombinedRoute.test.ts`.

- [ ] **Step 1: Update the tests first.**
  - **Map:** no Polyline is ever rendered, and numbered markers render.
  - **Ride confirmation:**
    - The estimate route isn't drawn.
    - A `POOL_CHANGED` join calls `cancelRide` and re-searches.
    - A card shows "+3 min" and "2nd".
  - **Route hook:** fetches `/route` once per status or `updated_at` change,
    and never on a driver move.
- [ ] **Step 2:** `cd Client/CarPoolApp && npm test` fails.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test`, `npx tsc --noEmit` and `npm run lint` all pass.

### Task 13: Driver app (DriverApp)

**Files:**
- Modify: `src/types/index.ts`. Mirror `StopType`, `RouteStop`, `StoredRoute`
  and the new `NavigationLinkResponse`. Delete the Combined* types.
- Modify: `src/services/driver.service.ts`:
  - `getPoolRoute(poolId)` → `GET /pools/:id/route`.
  - `markPickup` / `markDropoff` return the typed stop-progress response.
- Modify: `src/config/api.config.ts`. Delete `COMBINED_ROUTE`.
- Modify: `src/hooks/usePoolRoute.ts`. Returns `{ route, loading, refresh }`.
  It refetches on status or `updated_at` changes and after each stop action,
  never on a driver move.
- Create: `src/components/map/StopMarker.tsx`, the numbered badge.
- Modify: `src/components/pool/TripProgress.tsx`:
  - Numbered pins and no Polyline.
  - The "Stops" card lists the stored order.
  - The next stop has one button: "Picked up {name}" / "Dropped off {name}",
    which calls `markPickup` / `markDropoff`. Show errors in an Alert.
  - The billing dialog opens after each drop-off.
  - The main button, "Navigate to next stop", fetches `/navigation-link` and
    opens `links.nextStop.android`, falling back to `universal`. The second
    button, "Whole trip", opens `links.wholeTrip`.
  - "Complete Pool" is enabled when every stop is done.
  - Delete the "Undo Complete" toggle.
- Modify: `src/components/map/MapView.tsx`. Delete the Polyline.
- Test: rewrite `__tests__/usePoolRoute.test.ts`.

- [ ] **Step 1: Write the tests.**
  - **Route hook:** one fetch per status change, none on location changes,
    and a refetch after `refresh()`.
- [ ] **Step 2:** It fails. **Step 3:** Implement.
- [ ] **Step 4:** `cd Client/DriverApp && npm test`, `npx tsc --noEmit` and
  `npm run lint` all pass.

### Task 14: Dead code, docs and full verification

**Files:**
- Delete: `Server/src/services/routeOverlap.service.ts` and
  `Server/tests/unit/routeOverlap.service.test.ts`.
- Delete any leftovers that now have no importer. Grep each:
  - `utils/poolRoutes.ts`
  - `H3MatchingResult`, `DriverSearchResult`
  - `CONSTANTS.PICKUP_RANGE_KM` / `DESTINATION_RANGE_KM`
  - `AVERAGE_CITY_SPEED_KMH` users that are gone
- Update the docs:
  - `__docs__/architecture/pool-matching.md` (rewrite)
  - `__docs__/architecture/combined-route.md` → replace with the stored stop
    order and navigation
  - `__docs__/reference/api.md` (search, join, preview, route, navigation,
    pickup/dropoff)
  - `__docs__/reference/environment.md` (MATCH_*, OSRM_*)
  - `__docs__/database/` (the new column, functions and trigger, and the
    rollout order: migration, then server, then apps)
  - `__docs__/guides/maps-and-navigation.md`
  - `__docs__/README.md` (the "routing" link)
  - `CLAUDE.md` (the geospatial-matching and key-services lines)

- [ ] **Step 1:** Grep for every removed name across `Server/src`,
  `Server/tests` and both apps. Expected: no hits.
- [ ] **Step 2:** Update the docs, stating only what the code does.
- [ ] **Step 3: Verify everything.**
  - `cd Server && npx vitest run && npm run build`
  - Both apps: `npm test && npx tsc --noEmit && npm run lint`

  Report the counts against the baseline.
- [ ] **Step 4:** Run the HawkScan skill (autonomous-security hook). If the
  CLI or API key is missing, report that.
- [ ] **Step 5:** One fresh reviewer (most capable model) reviews the whole
  change against the spec. Fix what it confirms, then re-run Step 3.
