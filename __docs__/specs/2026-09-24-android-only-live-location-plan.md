# Android-only apps and cheaper live location: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each driver location update is written once. Riders see a car icon
glide between updates, and both apps are Android-only.

**Architecture:** The server writes H3 together with the GPS ping through one
backend-only database function. The driver app limits sends to one per 10 s.
The rider app animates the car with the Android map's native marker animation.
Route fetching in both apps moves into small hooks that ignore driver moves.

**Tech Stack:** Express 5 + vitest (Server), Supabase/Postgres (migration,
checked with PGlite), Expo 54 / RN 0.81 / react-native-maps 1.20.1 + jest
(both apps).

**Spec:** `__docs__/specs/2026-09-24-android-only-live-location-design.md`

## Global Constraints

- No commits. The user hasn't asked for them.
- Never touch the live Supabase project: no `db push`, no MCP writes.
- Server send limit: 10 s. Negative route cache: 90 s. App retry when there is
  no road line: 120 s. Glide duration: 0.5–10 s.
- Keep Android behaviour exactly wherever an iOS/web branch is removed.
- Match the surrounding code style: 2-space indent, single quotes, short
  "why" comments.

## Review Focus

1. **Migration applied before the server deploy.** Both server versions must
   work: H3 params are optional and NULL keeps the stored value.
2. **Driver stops moving.** The last position still reaches the server,
   thanks to the trailing send (Task 4 test).
3. **Rider screen mounts mid-trip.** The first position is placed without a
   glide (Task 5 test).
4. **Google stays down for the whole trip.** The app asks every 2 min and the
   server pays at most once per 90 s (Tasks 3 and 5 tests).
5. **Driver goes offline between the lookup and the write.** The RPC returns
   VEHICLE_NOT_FOUND, and the server answers 404 NOT_ONLINE, not success
   (Task 2 test).

---

### Task 1: One-write, backend-only `update_vehicle_location`

**Files:**
- Create: `Server/supabase/migrations/20260924000100_vehicle_location_single_write.sql`
- Check with a PGlite script in the scratchpad. It is not committed.

- [ ] **Step 1: Write the migration.**

```sql
DROP FUNCTION IF EXISTS public.update_vehicle_location(
  uuid, double precision, double precision, double precision, double precision, timestamptz
);

CREATE FUNCTION public.update_vehicle_location(
  p_vehicle_id UUID,
  p_latitude DOUBLE PRECISION,
  p_longitude DOUBLE PRECISION,
  p_heading DOUBLE PRECISION DEFAULT 0,
  p_speed DOUBLE PRECISION DEFAULT 0,
  p_recorded_at TIMESTAMPTZ DEFAULT NOW(),
  p_h3_index_res8 VARCHAR DEFAULT NULL,
  p_h3_index_res9 VARCHAR DEFAULT NULL
) RETURNS JSON AS $fn$
DECLARE
  v_recorded_at TIMESTAMPTZ;
BEGIN
  SELECT recorded_at INTO v_recorded_at FROM vehicle_locations
  WHERE vehicle_id = p_vehicle_id AND is_active = TRUE
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN json_build_object('success', false, 'reason', 'VEHICLE_NOT_FOUND');
  END IF;
  IF v_recorded_at > p_recorded_at THEN
    RETURN json_build_object('success', false, 'reason', 'STALE_UPDATE', 'message', 'Location update is older than current');
  END IF;
  UPDATE vehicle_locations
  SET lat = p_latitude, lng = p_longitude, heading = p_heading, speed_kmh = p_speed,
      recorded_at = p_recorded_at,
      h3_index_res8 = COALESCE(p_h3_index_res8, h3_index_res8),
      h3_index_res9 = COALESCE(p_h3_index_res9, h3_index_res9)
  WHERE vehicle_id = p_vehicle_id AND is_active = TRUE;
  RETURN json_build_object('success', true, 'vehicle_id', p_vehicle_id, 'updated_at', p_recorded_at);
END;
$fn$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp;

REVOKE ALL ON FUNCTION public.update_vehicle_location(uuid, double precision, double precision, double precision, double precision, timestamptz, varchar, varchar) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_vehicle_location(uuid, double precision, double precision, double precision, double precision, timestamptz, varchar, varchar) TO service_role;
```

  Add a header comment that says why: one UPDATE is one Realtime event;
  NULL H3 keeps the old server working; the function is backend-only because
  it takes any `vehicle_id`. `extensions` is in the search_path because
  PostGIS may live there, and the geography trigger needs it.

- [ ] **Step 2: Check it in PGlite** (see memory: schema verification
  harness). Apply every migration in order, then assert:
  - the old 6-arg call still works
  - the 8-arg call sets lat, lng, both H3 values and recorded_at in one
    statement
  - an older `p_recorded_at` gives STALE_UPDATE
  - an unknown vehicle gives VEHICLE_NOT_FOUND
  - `has_function_privilege` is false for anon and authenticated, and true
    for service_role
  - only one function named `update_vehicle_location` exists

  Expected: all pass.

### Task 2: Server `updateLocation` does one lookup and one write

**Files:**
- Modify: `Server/src/controllers/driver.controller.ts` (`updateLocation`).
- Modify: `Server/src/services/smartRoute.service.ts`: delete
  `checkAndRecalculateIfOffRoute` and `updateRouteWithDriverLocation`.
- Modify: `Server/src/services/googleMaps.service.ts`: drop `ios` from
  `generatePlatformNavigationLinks`, returning `{ universal, android }`.
- Test: create `Server/tests/unit/driverLocation.controller.test.ts`.
- Test: modify `Server/tests/unit/smartRoute.service.test.ts` to remove the
  one-shot stub test.

- [ ] **Step 1: Write failing tests.** Mock `../../src/config/supabase`. The
  `from` mock returns a chain `select → eq → eq → single`, and `rpc` is a
  `vi.fn`. Cases:
  - One `from('vehicle_locations')` lookup, then one `rpc('update_vehicle_location', …)`
    whose args include `p_h3_index_res8` and `p_h3_index_res9`, equal to
    `h3Utils.latLngToH3(point, 8 | 9)`.
  - There is no `from('pools')` and no `.update(`.
  - The response data is `{ lat, lng, h3_index }`, with no
    `route_recalculated`.
  - STALE_UPDATE gives 409. VEHICLE_NOT_FOUND gives 404 NOT_ONLINE. No
    active row gives 404 NOT_ONLINE.
  - An RPC error goes to `next(error)`.
- [ ] **Step 2: Run** `cd Server && npx vitest run tests/unit/driverLocation.controller.test.ts`.
  Expected: FAIL (two updates, a pools query, `route_recalculated` present).
- [ ] **Step 3: Implement.**
  - Compute H3 before the RPC and pass both values.
  - Treat any `!result.success` other than stale as 404 NOT_ONLINE.
  - Remove the H3 `.update`, the pools query and the off-route call.
  - Remove imports that are now unused.
  - Delete the two stubs and their test.
  - Drop `ios` from the navigation links.
- [ ] **Step 4: Run** `npx vitest run tests/unit/driverLocation.controller.test.ts tests/unit/smartRoute.service.test.ts`.
  Expected: PASS.

### Task 3: Server keeps a no-road-line route for 90 s

**Files:**
- Modify: `Server/src/services/smartRoute.service.ts` (the
  `calculateCombinedRoute` `.then`).
- Test: `Server/tests/unit/smartRoute.service.test.ts`.

- [ ] **Step 1: Change the two tests** that expect `set` not to be called for
  a no-geometry route ("does not fabricate…", "never turns stop
  coordinates…"). They should now expect `set(key, route, 90)`.
- [ ] **Step 2: Add a test.** A cached no-geometry route is returned on the
  next call without a new matrix, when `shouldRefreshDegradedRoute` is
  false.
- [ ] **Step 3: Run** the smartRoute tests. Expected: the 2 changed tests FAIL.
- [ ] **Step 4: Implement.** Add `NO_ROAD_GEOMETRY_CACHE_TTL = 90`. Every
  non-null route is cached, using 7200 when it has a road line and 90 when it
  doesn't. Update the comment to explain why.
- [ ] **Step 5: Run** the smartRoute tests. Expected: PASS.

### Task 4: Driver app sends at most every 10 s and ignores moves for routes

**Files:**
- Create: `Client/DriverApp/src/utils/throttleLatest.ts`
- Create: `Client/DriverApp/src/hooks/usePoolRoute.ts`
- Modify: `Client/DriverApp/src/components/pool/TripProgress.tsx`
- Test: create `Client/DriverApp/__tests__/throttleLatest.test.ts`
- Test: create `Client/DriverApp/__tests__/usePoolRoute.test.ts`

**Interfaces:**
- `throttleLatest<T>(send: (value: T) => void, intervalMs: number): { push(value: T): void; cancel(): void }`
- `usePoolRoute(poolId: string, poolStatus: string, driverLocation: { lat: number; lng: number } | null): { combinedRoute: CombinedRouteResponse | null; loadingCombinedRoute: boolean }`

- [ ] **Step 1: Write the failing throttle tests** (fake timers):
  - the first value is sent at once
  - values inside 10 s are held, and only the newest is sent when the window
    ends
  - after an idle window the next value is sent at once
  - `cancel()` drops a held value
- [ ] **Step 2: Write the failing hook tests.** Mock `driverService.getPoolRoute`.
  - One fetch when the location first appears, and none when it moves.
  - A refetch when `poolStatus` changes.
  - With no road line, one more fetch after 120 s. With a road line, none.
  - No fetch for statuses outside READY_TO_START / STARTED /
    WAITING_FOR_DRIVER.
- [ ] **Step 3: Run** `cd Client/DriverApp && npx jest throttleLatest usePoolRoute`.
  Expected: FAIL (modules missing).
- [ ] **Step 4: Implement.**
  - `throttleLatest`: leading send, trailing send of the newest held value,
    timer based.
  - `usePoolRoute`: move the existing fetch/retry effect in unchanged.
    - Its deps become `hasDriverLocation`, not the object.
    - It reads the latest location from a ref kept in sync by an effect.
    - Add a 120 s retry effect for routes with no road line.
  - `TripProgress`:
    - The GPS watcher stays at 5 s / 20 m, so the driver's own map stays
      live.
    - Push GPS fixes through `throttleLatest(…, 10_000)`, cancelled on
      unmount.
    - Guard the watcher against unmount before `watchLocation` resolves.
    - Use `usePoolRoute`.
- [ ] **Step 5: Run** the two test files. Expected: PASS.

### Task 5: Rider app car glide, steady camera, route hook

**Files:**
- Create: `Client/CarPoolApp/components/DriverMarker.tsx`
- Create: `Client/CarPoolApp/hooks/useCombinedRoute.ts`
- Modify: `Client/CarPoolApp/components/GoogleMapView.tsx`: new
  `driverLocation` prop, which is not part of `fitKey`.
- Modify: `Client/CarPoolApp/components/TripProgress.tsx`:
  - use the hook
  - pass `driverLocation`
  - remove the live driver from `markers`
  - remove the iOS navigation link
- Test: create `Client/CarPoolApp/__tests__/DriverMarker.test.tsx`
- Test: create `Client/CarPoolApp/__tests__/useCombinedRoute.test.ts`
- Test: extend `Client/CarPoolApp/__tests__/GoogleMapView.native.test.tsx`

**Interfaces:**
- `DriverMarker({ coordinate }: { coordinate: { latitude: number; longitude: number } })`.
  Default export. Named export `glideDuration(ms: number): number`, which
  clamps to 500–10 000.
- `useCombinedRoute({ poolId, poolStatus, poolUpdatedAt, driverPosition }): { combinedRoute, loadingCombinedRoute, combinedRouteError, navigationLink, loadingNavLink }`

- [ ] **Step 1: Write failing DriverMarker tests.** Mock react-native-maps
  with a `forwardRef` Marker that exposes `animateMarkerToCoordinate`.
  - The first render places the marker at `coordinate`, with no animate call.
  - A new coordinate calls `animateMarkerToCoordinate(newCoord,
    glideDuration(elapsed))`, and the `coordinate` prop stays at the first
    position.
  - `glideDuration` clamps 100 → 500 and 60 000 → 10 000.
  - `tracksViewChanges` is true at first and false after 500 ms.
- [ ] **Step 2: Write failing hook tests** (same cases as Task 4, using
  `poolService.getCombinedRoute` and `getNavigationLink`). Also: an
  `updated_at` change refetches.
- [ ] **Step 3: Write the failing GoogleMapView test.** When only
  `driverLocation` changes, `fitToCoordinates` is not called again.
- [ ] **Step 4: Run** `cd Client/CarPoolApp && npx jest DriverMarker useCombinedRoute GoogleMapView`.
  Expected: FAIL.
- [ ] **Step 5: Implement.**
  - `DriverMarker`:
    - a blue round badge with a white `CarFront` (lucide-react-native)
    - `anchor` 0.5/0.5, title "Driver"
    - the coordinate prop is fixed at first render
    - moves go through the ref command
    - `tracksViewChanges` turns false 500 ms after mount
  - `useCombinedRoute`: the rider effects move in unchanged, with the same
    ref/`hasDriverPosition` change as Task 4, plus the 120 s retry.
  - `TripProgress`: wire it up. The navigate button's loading state is the
    hook's `loadingNavLink` OR the local on-demand fetch.
- [ ] **Step 6: Run** the three test files. Expected: PASS.

### Task 6: CarPoolApp Android-only

**Files:**
- **Config:** `package.json` (+lock), `app.json`, `eas.json`,
  `jest.config.js`, `jest.setup.js`.
- **Delete:** `main.tsx`, `App.tsx`, `index.css`, `jest.environment.js`,
  `hooks/use-color-scheme.web.ts`, `components/ui/icon-symbol.tsx`,
  `components/ui/icon-symbol.ios.tsx`, `components/haptic-tab.tsx`,
  `app/(tabs)/explore.tsx`, `components/external-link.tsx`,
  `components/parallax-scroll-view.tsx`.
- **Modify:**
  - `constants/theme.ts`: drop `Fonts`.
  - `contexts/NotificationContext.tsx`
  - `services/pool.service.ts`: `platformLinks` without `ios`.
  - `app/login.tsx`, `components/{DestinationSearch,LocationSearch,TripsScreen,ChatScreen,DriverChatScreen,SupportChatScreen,PersonalInfo,PaymentMethods,SavedPlaces,StaticMapView,GoogleMapView}.tsx`

- [ ] **Step 1: Remove packages.** Run
  `npm uninstall @react-google-maps/api embla-carousel-react expo-symbols leaflet lucide-react react-dom react-leaflet react-native-web @types/leaflet`
  and drop jsdom if no test uses it. Remove the `ios` and `web` scripts, and
  the `ios`/`web` blocks in `app.json`/`eas.json`.
- [ ] **Step 2: Delete** the files listed above. Drop the `localStorage` mock.
  Set the jest preset to `jest-expo/android`.
- [ ] **Step 3: Replace each `Platform.OS === 'ios' ? A : B` with `B`.**
  - The web early return in NotificationContext goes.
  - The Android channel setup becomes unconditional.
  - Fix comments that mention web.
- [ ] **Step 4: Run** `npx jest && npx tsc --noEmit && npm run lint` and
  `npx expo export --platform android --output-dir <scratchpad>`.
  Expected: all pass, and the bundle builds.

### Task 7: DriverApp Android-only

**Files:**
- **Config:** `package.json` (+lock), `app.json`, `eas.json`,
  `jest.config.js`.
- **Modify:**
  - `src/components/ui/utils.ts`: gets `cn`.
  - `src/services/notification.service.ts`
  - `src/types/index.ts`: `platformLinks` without `ios`.
  - `src/components/screens/{LoginScreen,RegisterScreen,ContactInfoScreen}.tsx`
  - `src/components/map/MapView.tsx` and
    `src/components/pool/TripProgress.tsx`: use `provider={PROVIDER_GOOGLE}`.
- **Delete:** `src/components/ui/utils.native.ts`,
  `src/components/ui/use-mobile.native.ts`, and `jest.environment.js` if it
  is unused.

- [ ] **Step 1: Remove packages** with `npm uninstall expo-symbols react-dom react-native-web`
  (keep any the code imports). Remove the scripts and the app.json/eas.json
  blocks.
- [ ] **Step 2: Remove the platform branches** as in Task 6. Merge `utils`.
  Jest config: `haste: { defaultPlatform: 'android', platforms: ['android', 'native'] }`.
- [ ] **Step 3: Run** `npx jest && npx tsc --noEmit && npm run lint` and the
  Android export. Expected: all pass.

### Task 8: CI, docs, CLAUDE.md

**Files:**
- `.github/workflows/ci.yml`: web export → `npx expo export --platform android`.
- `.github/workflows/e2e.yml`: delete the `playwright-web` job.
- `.github/workflows/expo-preview.yml`: remove the iOS line and text.
- `__docs__/guides/*`, `__docs__/architecture/README.md` and `CLAUDE.md`:
  Android-only, plus the new location flow. Report and history docs stay as
  they are.

- [ ] **Step 1: Edit** the files. Grep both apps' guides for
  `ios|web|leaflet|Expo Go` and fix what is now wrong.
- [ ] **Step 2: Run** `node -e` YAML parses of the three workflows
  (js-yaml from node_modules). Expected: all parse.

### Task 9: Whole-change verification and review

- [ ] **Step 1: Server.** Run `cd Server && npm test && npm run build`.
  Expected: PASS. Live-DB tests are reported as-is.
- [ ] **Step 2: Apps.** Run jest, tsc, lint and the Android export in both
  apps. Expected: PASS.
- [ ] **Step 3: Review.** Run a whole-diff code review, fix the findings,
  and re-run steps 1–2.
- [ ] **Step 4: Security scan.** Run the hawkscan skill. If its runtime or API
  key is missing, report that.
- [ ] **Step 5: Wrap up.**
  - Update memories: maps cost gap fixed, Android-only, migration pending.
  - Report to the user: what changed, the migration rollout order, and what
    only a phone can verify.
