# Environment Variables

Everything the **server** actually reads. All env access goes through
`Server/src/config/env.ts` — if a variable is not listed there, adding it to
`.env` does nothing. `Server/.env.example` lists exactly these variables.

---

## Required

| Variable | Purpose |
|---|---|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_ANON_KEY` | Client-side key |
| `SUPABASE_SERVICE_ROLE_KEY` | Server key — bypasses RLS, never ship to a client |

## Core

| Variable | Default | Purpose |
|---|---|---|
| `NODE_ENV` | `development` | Enables production CORS allow-list |
| `PORT` | `3000` | Listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `FRONTEND_URL` | — | Password-reset email link (`FRONTEND_URL/reset-password`); must be in Supabase's Redirect URLs. Unset, Supabase uses its Site URL |
| `ALLOWED_ORIGINS` | `https://ridepool.app` | Comma-separated; production CORS only |
| `LOG_LEVEL` | `info` | Winston level |
| `SHUTDOWN_TIMEOUT` | `30000` | Graceful shutdown drain window (ms) |

## Caching

| Variable | Default | Purpose |
|---|---|---|
| `MVP_MODE` | `false` | `true` → in-memory cache, no Redis |
| `SKIP_REDIS` | `false` | Same effect as `MVP_MODE=true` |
| `REDIS_URL` | `redis://localhost:6379` | |
| `REDIS_KEY_PREFIX` | `ridepool:` | |
| `REDIS_DEFAULT_TTL` | `300` | Seconds |
| `MEMORY_CACHE_MAX_SIZE` | `1000` | Entries (MVP mode) |
| `MEMORY_CACHE_TTL` | `300` | Seconds (MVP mode) |

In MVP mode the cache is per-process — it is not shared between instances.

## Maps

| Variable | Purpose |
|---|---|
| `GOOGLE_MAPS_API_KEY` | Server-side key. Enable Directions API, Routes API, Places API (New) and Geocoding API. Never put it in an app. |

Without it the server falls back to haversine estimates and geometric routing;
nothing crashes, but ETAs and polylines degrade, and place search answers only
from saved places and recent trips.

Place search (`/api/maps`) budget:

| Variable | Default | Purpose |
|---|---|---|
| `MAPS_DAILY_GOOGLE_CALLS_PER_USER` | `50` | Google Places/Geocoding calls per user per day (UTC) |
| `MAPS_DAILY_GOOGLE_CALLS_TOTAL` | `2000` | The same, all users together. Past either cap, search returns local results only |
| `MAPS_REQUESTS_PER_MINUTE` | `60` | `/api/maps` requests per user per minute |

The daily counts live in memory, per server instance.

## Rate limits

| Variable | Default | Purpose |
|---|---|---|
| `TRUST_PROXY` | none | Proxy hops in front of the server (`1` behind one load balancer). Rate limits key on the client IP, which is only right when this matches |
| `RATE_LIMIT_IP_MAX` | `5000` in production | Requests per 15 minutes per client IP across `/api` |
| `RATE_LIMIT_USER_MAX` | `1500` in production | Requests per 15 minutes per signed-in user across logged-in routes |

## H3 geospatial

| Variable | Default | Purpose |
|---|---|---|
| `H3_RESOLUTION_PICKUP` | `9` | ~0.35 km cells |
| `H3_RESOLUTION_DESTINATION` | `7` | ~2.4 km cells |
| `H3_RESOLUTION_DRIVER` | `8` | |
| `H3_SEARCH_RADIUS` | `2` | Generic fallback radius |
| `H3_SEARCH_RADIUS_PICKUP` | `6` | ~2.1 km |
| `H3_SEARCH_RADIUS_DESTINATION` | `2` | ~4.8 km |

## Advance booking

Every window is in **units**; `ADVANCE_TIME_UNIT` decides whether a unit is a
minute or a second. Never hardcode a duration — read it from
`config.advanceBooking` via `utils/advanceWindow.ts`.

| Variable | Default | Purpose |
|---|---|---|
| `ADVANCE_TIME_UNIT` | `minutes` | `seconds` compresses every window for dev/QA |
| `ADVANCE_POOL_WINDOW` | `30` | Max pickup spread within one pool |
| `ADVANCE_CONFIRM_LEAD` | `10` | How far ahead confirmation opens |
| `ADVANCE_CONFIRM_WINDOW` | `5` | How long riders have to confirm |
| `ADVANCE_MAX_LEAD_DAYS` | `7` | Furthest ahead a pickup may be booked |
| `ADVANCE_SOLO_FALLBACK` | `false` | Allow dispatching a single-rider pool |

Production must keep `ADVANCE_TIME_UNIT` at the default.

## Notifications

| Variable | Purpose |
|---|---|
| `FCM_SERVER_KEY` | Firebase Cloud Messaging, through the legacy send API that Google shut down in 2024, so it delivers nothing. Without it, notifications are stored in the database but never pushed. |

---

## Removed config

These were once in `.env.example` but no code reads them, so setting them has
no effect: `KNOCK_*` (never implemented) · `MAPBOX_ACCESS_TOKEN`,
`ROUTING_PROVIDER` (no Mapbox code path) · `SSLCOMMERZ_*`, `BKASH_*`
(gateways are placeholders) · `RATE_LIMIT_WINDOW_MS`,
`RATE_LIMIT_MAX_REQUESTS` (use `RATE_LIMIT_IP_MAX` and `RATE_LIMIT_USER_MAX`)
· `PLATFORM_SURCHARGE_BDT`, `DRIVER_COMMISSION_RATE`, `LOOKUP_TIME_MS`,
`COOLDOWN_DURATION_MS`, `MAX_CANCELLATIONS_BEFORE_PENALTY`,
`PROMISE_MONEY_AMOUNT_BDT` (hardcoded in the services) ·
`H3_WORKER_POOL_SIZE`, `METRICS_ENABLED`, `METRICS_PORT`,
`TRACE_SAMPLE_RATE`, `SESSION_SECRET`, `JWT_*`. In the apps:
`EXPO_PUBLIC_GOOGLE_MAPS_API_KEY`, `EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN`,
`EXPO_PUBLIC_APP_NAME`, `EXPO_PUBLIC_APP_VERSION`.

> **Security**: earlier commits held real Supabase keys and a Google Maps key in
> `Server/.env.example`, both `app.config.js` files and
> `Client/DriverApp/.env.example`. They are placeholders now, but git history
> keeps the old values, so those keys must be rotated.

## Client apps

Client variables prefixed `EXPO_PUBLIC_` are compiled into the JS bundle, so
they are **public**. Never put a key there.

| Variable | Purpose |
|---|---|
| `EXPO_PUBLIC_API_URL` | Backend base URL. On a phone use the PC's LAN IP, not `localhost` (emulator: `10.0.2.2`). Plain `http://` works only in development builds; preview/production APKs need `https://` |
| `EXPO_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Anon or publishable key, never the service_role/secret key |
| `EXPO_PUBLIC_REDIRECT_URL` | OAuth return address (`carpoolapp://auth`, `driverapp://auth`); must be in Supabase's Redirect URLs |
| `GOOGLE_MAPS_ANDROID_API_KEY` | Android Maps SDK key. Read only by `app.config.js` when the Android app is built, so it never reaches the JS bundle. Allow it only "Maps SDK for Android" |

**EAS builds never see `.env`** (it is gitignored, and EAS uploads only what git
would). They read variables from EAS environments instead:

- Development builds load their JS from your PC, so they need only
  `GOOGLE_MAPS_ANDROID_API_KEY` on EAS. It is set as a sensitive variable in
  both EAS projects, for all three environments.
- Preview and production APKs bundle the JS on EAS, so every `EXPO_PUBLIC_`
  variable above must also be set in that EAS environment (`eas env:set`,
  visibility plain text or sensitive).

See [../guides/google-maps-setup.md](../guides/google-maps-setup.md).

## Pool matching and OSRM

Checked at startup by `Server/src/config/matching.ts`: a bad value stops the server.

| Variable | Default | Meaning |
|---|---|---|
| `MATCH_MAX_EXTRA_MINUTES` | 7 | Most minutes a rider may lose to the pool |
| `MATCH_MAX_EXTRA_PERCENT` | 25 | ...or this % of their solo time, whichever is smaller |
| `MATCH_MAX_ADDED_DRIVING_PERCENT` | 75 | Most extra driving a new rider may add, as % of their solo distance |
| `MATCH_TRAFFIC_WINDOWS` | empty | JSON list of Dhaka-time windows with their own time limits (see `.env.example`) |
| `MATCH_OSRM_SCREEN_FACTOR` | 1.5 | How much looser the OSRM screen's time limits are |
| `MATCH_GOOGLE_FINALISTS` | 5 | Pools per search that get the Google traffic check, and the most a search shows (without Google every screened pool gets the free OSRM final check) |
| `MATCH_TRAFFIC_CHECK` | true | Google traffic check on or off |
| `MATCH_GOOGLE_REUSE_SECONDS` | 180 | How long a join may reuse its search's traffic check (whole seconds; 0 turns reuse off) |
| `MATCH_SHORTLIST_RING` | 2 | H3 res-7 rings around a member's trip line that count as nearby |
| `MATCH_OSRM_CANDIDATES` | 8 | Most pools sent to OSRM per search |
| `OSRM_CAR_URL` | public demo server | Required with `NODE_ENV=production` |
| `OSRM_CNG_URL` | `OSRM_CAR_URL` | CNG profile (avoids the elevated expressway) |
| `OSRM_DATASET_VERSION` | demo / default | Part of every table cache key |
| `OSRM_TIMEOUT_MS` | 3000 | Per request; one retry, then routing is unavailable |
| `OSRM_SNAP_RADIUS_M` | 75 | How far a pin may be from a road |
| `OSRM_APPROACH` | curb (unrestricted on the demo server) | Side-of-road approach |
| `OSRM_MIN_INTERVAL_MS` | 1000 on the demo server, else 0 | Gap between OSRM requests |
