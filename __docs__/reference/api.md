# API Reference

Base path: `/api`. Mounted in `Server/src/routes/index.ts`.

This is the endpoint **map** — the authoritative request/response shapes are the
Zod schemas in each controller and the types in `shared/src/`.

---

## Conventions

**Success**

```json
{ "success": true, "data": { }, "timestamp": "2026-09-23T…Z" }
```

**Error**

```json
{ "success": false, "error": { "code": "POOL_NOT_FOUND", "message": "Pool not found" }, "timestamp": "…" }
```

Built by `src/utils/response.ts`. Validation failures add
`error.details` (the Zod `issues` array). A few endpoints attach extra
context directly to `error` — for example `ends_at` on a cooldown, `pool_id` on
a conflicting pool.

**Auth**: every route except `/auth/*` public entries requires
`Authorization: Bearer <supabase-jwt>`.

Payment, wallet and account-change routes (`PUT /users/profile`,
`PUT /users/gender-preference`, `DELETE /users/account`,
`POST /auth/change-password`, `POST /driver/vehicle`, and `POST /offline/sync`
and `/offline/resolve-conflicts`, which can replay profile updates) re-check the
session with Supabase on every request; other routes check the token locally.

`POST /auth/change-password` needs the right `current_password`, otherwise it
answers 400 `INVALID_CURRENT_PASSWORD` (503 if Supabase can't be reached). On
success Supabase ends all of the user's other sessions, including the one the
app sent the request with, so the response carries a new `session` (same shape
as login's) that the app must switch to. `POST /auth/logout` ends only the
caller's session on that device.

**Rate limits** (`src/middleware/rateLimiter.ts`), production values: a general
per-IP limiter on `/api`; login, register and reset-password at 5/min per
IP + email and 60/min per IP, and register also at 10/min per IP; per signed-in
user, pool search at 5/min, money actions (payment, top-up, withdraw, pay) at
10/min shared, change-password at 5/min, and 1500 requests per 15 min across
all logged-in routes.

---

## Endpoints

### `/auth`
`POST /register` · `POST /login` · `POST /logout` · `POST /refresh` ·
`GET /verify-email` · `POST /reset-password` · `GET /me`

### `/users`
`GET|PUT /profile` · `PUT /gender-preference` · `POST|DELETE /device-token` ·
`GET /notifications` · `POST /notifications/:notificationId/read` ·
`POST /notifications/read-all` · `GET|PUT /notifications/preferences` ·
`DELETE /account`

### `/pools`
| Method | Path | Notes |
|---|---|---|
| GET | `/search` | Rate-limited. H3 matching, 3 passes. |
| POST | `/`, `/create` | Create a pool |
| GET | `/:poolId` | Detail |
| GET | `/:poolId/preview` | Pre-join preview |
| GET | `/:poolId/combined-route` | **Current** traffic-optimized route |
| POST | `/:poolId/combined-route/update` | Always `needsRecalculation: false` |
| GET | `/:poolId/route` | **Legacy** geometric route |
| GET | `/:poolId/fare` | Fare breakdown |
| POST | `/:poolId/join`, `/leave`, `/cancel` | `join` goes through `atomic_join_pool` |
| POST | `/:poolId/extend-search`, `/complete-search` | Two-phase lookup timer |
| GET | `/:poolId/navigation-link` | Free Google Maps deep link |

### `/advance-bookings`
`GET /` · `POST /` · `PATCH /:rideId` · `DELETE /:rideId` ·
`POST /:poolId/confirm`

### `/rides`
`GET /estimate` · `POST /request` · `GET /history` · `PUT /:rideId/cancel`

### `/driver`
`POST /go-online` · `POST /go-offline` · `GET /status` · `PUT /location` ·
`GET /available-pools` · `POST /pools/:poolId/accept|reject|unassign` ·
`GET /active-pool` · `POST /ride/start|complete` ·
`POST /pickup/:passengerId` · `POST /dropoff/:passengerId` ·
`GET /earnings/today` · `GET /earnings/history` · `GET /stats` ·
`POST /vehicle`

`accept` goes through `atomic_accept_pool` (`SKIP LOCKED`).

### `/wallet`
`GET /balance` · `POST /topup` · `POST /add-funds` · `POST /withdraw` ·
`GET /transactions` · `GET /check-balance` · `POST /pay`

### `/payments`
`POST /process` · `GET /history`

### `/promos`
`POST /validate` · `GET /active` · `GET /history` · `POST /` ·
`DELETE /:promoId`

### `/priyo-sathi`
`GET /` · `POST /` · `GET /requests` · `GET /nearby` · `GET /invite/:rideId` ·
`POST /invite/:rideId/accept` · `POST /requests/:requestId/respond` ·
`DELETE /:companionId` · `POST /:companionId/block` ·
`POST /:companionId/invite`

### `/messages`
`POST /` · `GET /conversations` · `GET /conversations/:conversationId` ·
`GET /unread-count` · `GET /:conversationId` ·
`POST /conversations/:conversationId/read` · `POST /messages/:messageId/read` ·
`POST /:messageId/read`

### `/ratings`
`POST /` · `GET /me` · `GET /user/:userId` · `GET /user/:userId/breakdown` ·
`GET /ride/:rideId`

### `/saved-places`
`GET /` · `POST /` · `GET|PUT|DELETE /:placeId`

### `/offline`
`GET /package` · `POST /sync` · `POST /resolve-conflicts` · `GET /pending` ·
`GET /status` · `DELETE /clear`

### `/navigation`
`POST /deep-link` — builds a Google Maps URL. **Free**, no API call.

### `/analytics`
`GET /dashboard` · `GET /rides` · `GET /drivers` · `GET /users` · `GET /revenue`

### Health
`GET /health` and friends, mounted before `/api` in `app.ts`
(`controllers/health.controller.ts`).

## Pool matching endpoints (stored stop order)

- `GET /api/pools/search` → `pools: PoolMatchSummary[]` (`poolId, isAdvance, scheduledPickupAt, currentPassengers, maxPassengers, seatsLeft, yourExtraMinutes, yourTripMinutes, yourPickupStop, stopCount, trafficChecked`) plus `routing_unavailable`. 422 `PIN_NOT_ROUTABLE` when no road is near the pin.
- `POST /api/rides/request` → only creates the ride: `{ success, data: ride, message, timestamp }`.
- `POST /api/pools/:poolId/join { ride_id }` → `{ pool_id, member_id, fare_per_person, current_passengers, stop_order, your_extra_minutes, traffic_checked }`. 400 with `POOL_CHANGED`, `POOL_FULL`, `POOL_NO_LONGER_JOINABLE`, `POOL_NO_LONGER_ACTIVE`, `VEHICLE_TYPE_MISMATCH`, `GENDER_NOT_COMPATIBLE`, `RIDE_NOT_AVAILABLE`, `ALREADY_IN_POOL` (also for a rider who left that pool: one join per rider and pool), or `ROUTE_NOT_COMPATIBLE` + `reason`; 503 `ROUTING_UNAVAILABLE`. `RIDE_NOT_AVAILABLE` also covers a cancelled or finished ride. Repeating a join that already went through answers 200 with `already_joined: true` (the app retries after a lost answer).
- `POST /api/driver/pools/:poolId/accept` → 409 `POOL_ALREADY_ASSIGNED` when another driver took the pool first; nothing changes for this driver.
- `GET /api/pools/:poolId/preview` → `{ poolId, memberCount, userEstimate: { fare, savings, durationMinutes, distanceKm, extraMinutes }, stops, trafficChecked }`. Never calls Google.
- `GET /api/pools/:poolId/route` → `{ poolId, poolStatus, stops, nextStopOrder, totals }`; members and the driver only (403 `NOT_MEMBER`).
- `GET /api/pools/:poolId/navigation-link` → `{ poolId, nextStop, links: { nextStop, wholeTrip, overview }, navigationUrl, platformLinks, orderedStops }`.
- `POST /api/driver/pickup/:passengerId`, `/dropoff/:passengerId` → `{ passenger_id, ride_id, status, pool_status, next_stop, all_passengers_dropped }`; 404 `NO_ACTIVE_POOL`, 409 `PICKUP_NOT_DONE`.
- `POST /api/driver/ride/start` → moves the pool to STARTED only; each ride starts at its own pickup.
- `GET /api/driver/active-pool` → `active_pool` includes `updated_at`; the driver app reloads the stops when it changes (a stop marked done, a rider leaving).
- Removed: `GET /api/pools/:poolId/combined-route` and `POST .../combined-route/update`.
