# Android-only apps and cheaper live driver location

Date: 2026-09-24 · Status: approved design, not yet built

## Goal

Riders see the driver's car glide smoothly on the map, while the server and
Supabase do less work per driver, and nothing new is paid to Google. Both apps
become Android-only.

## Decisions (agreed with the user)

1. **One write per location update.** The driver's GPS ping is saved in one
   UPDATE, so riders get one Realtime event instead of two.
2. **No dead lookup.** `PUT /api/drivers/location` stops querying the active
   pool and stops calling the off-route check, which never does anything.
3. **Slower sends, smooth glide.** On a trip the driver app sends its location
   at most every 10 s. The rider app glides a car icon between updates.
4. **Earlier leak fixes.** (a) Neither app restarts the route fetch when the
   driver moves. (b) The server keeps a "no road line" route for 90 s.
5. **Android only.** Remove iOS and web from both apps, the CI jobs, the setup
   guides and CLAUDE.md. Thesis and history docs stay as they are.

## Rules an implementer can't find in the code

- **Database function.** A new migration replaces `update_vehicle_location`
  so it also takes `p_h3_index_res8` / `p_h3_index_res9`. When they are NULL,
  the stored values are kept, so the old server still works once the migration
  is in. The old signature must be dropped first. With both versions present,
  PostgREST can't choose between them (PGRST203).
- **Backend-only function.** The function runs as its owner and takes any
  `vehicle_id`, so it must not be callable by `anon` or `authenticated`.
  Revoke it from PUBLIC, anon and authenticated, and grant it to service_role.
- **Rollout order.** Apply the migration first, then deploy the server. The
  live database isn't baselined, so apply the migration yourself. Never run
  `db push` for it.
- **Driver app.** GPS still updates the driver's own map every 5 s / 20 m.
  Only the server send is limited, to at most once per 10 s. The last position
  is always sent, so a stopped car shows where it really stopped.
- **Rider glide.** Use the Android marker command `animateMarkerToCoordinate`.
  It runs natively, with no JS work per frame. Glide time is the time since the
  previous update, between 0.5 s and 10 s. The first position is placed without
  a glide. The marker's `coordinate` prop stays at the first position; later
  moves go only through the command. The car badge redraws its view
  (`tracksViewChanges`) only until the icon has rendered.
- **Camera.** The rider map frames the route and the stops. A driver move
  never re-frames it.
- **Route re-fetch.** A driver move is not a reason to fetch the route again.
  Only the phase changes that (no driver yet → driver known), plus pool status
  or membership. If the loaded route has no road line, ask again after
  2 minutes. That is longer than the 90 s server cache, so each retry can get
  a fresh result.
- **Negative cache.** A route without a road line is cached for 90 s. A route
  with a road line keeps the 2-hour cache. The degraded-route refresh rule in
  `googleMaps.service.ts` stays as it is.
- **Tests.** Jest runs both apps as Android.

## Android-only cleanup (both apps)

- **Settings.** Remove `ios` and `web` from `app.json`, `eas.json` and the
  npm scripts (`ios`, `web`).
- **Packages.** Remove react-dom, react-native-web, leaflet, react-leaflet,
  @types/leaflet, @react-google-maps/api, lucide-react, embla-carousel-react
  and expo-symbols.
- **Files.**
  - Web entry leftovers: `main.tsx`, `App.tsx`, `index.css`.
  - Web/iOS variants: `use-color-scheme.web.ts`, `icon-symbol*.tsx`,
    `haptic-tab.tsx`.
  - The template `explore` screen, plus `external-link.tsx` and
    `parallax-scroll-view.tsx`, which only it used.
  - DriverApp's `utils.native.ts`, merged into `utils.ts`, and the unused
    `use-mobile.native.ts`.
  - The unused jest environment and the `localStorage` mocks.
- **Code.** Remove `Platform.OS === 'ios' | 'web'` branches, keeping Android
  behaviour. Remove the `ios` navigation link (server and apps).
- **CI.** Export an Android bundle instead of web, and drop the Playwright
  web job.

## Testing

- **Server (vitest).**
  - `updateLocation` does one lookup and one RPC with H3, with no pool query
    and no second UPDATE.
  - The negative cache uses a 90 s TTL.
  - The removed stubs are gone.
- **Migration.** Run it in PGlite (see memory: schema verification harness):
  - one UPDATE sets every field
  - a stale ping is rejected
  - only service_role has EXECUTE
- **Apps (jest).**
  - the send limit (first, suppressed, trailing, cancel)
  - the glide (first placement, animate call, duration clamp)
  - the route hook (no refetch on move, 2-minute retry)
  - the camera ignoring driver moves
  - existing tests
- **Checks.** `tsc`, `lint`, server `build`, and an Android `expo export` in
  both apps.
- **Not possible here.** A run on a real phone. The user checks the glide and
  the car icon on a device.

## Out of scope

- Server CORS.
- The device-token `platform` check constraint.
- Report and history docs.
- Grants on other database functions: flagged separately.
