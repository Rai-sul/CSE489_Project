# Maps and Navigation

What riders and drivers actually see, and which parts cost money.

---

## In-app map

Both apps are Android-only and use `react-native-maps` with the Google
provider (Maps SDK for Android: no per-use charge). In the rider app,
`Client/CarPoolApp/components/`:

| Component | Role |
|---|---|
| `GoogleMapView.tsx` | The map: route line, stop pins, camera framing |
| `DriverMarker.tsx` | The assigned driver's car, gliding between updates |
| `StaticMapView.tsx` | Card with an "Open in Google Maps" link, shown in Expo Go |

**Visible today**: the combined route polyline, ordered pickup/drop-off
markers, the live driver's car and the user marker, plus server-supplied ETAs
when a Google Maps key is configured.

### Live driver location

- The driver app's GPS updates the driver's own map every 5 s / 20 m, but it
  sends the position to the server at most once every 10 s. The newest
  position is always sent in the end, so a stopped car shows where it stopped.
- During a trip a background task (a foreground service with a "Trip in
  progress" notification) keeps sending while the app is in the background,
  e.g. after Navigate opens Google Maps. It asks for a fix every 10 s even
  when the car is stopped, and shares the same 10 s limit as the screen, so
  nothing is sent twice. It stops when the trip screen closes; the home screen
  also stops any sharing left running after a crash.
- The server saves each ping in one database update
  (`update_vehicle_location()`, backend-only), which is one Realtime event for
  every rider watching that car.
- The rider app glides the car to each new position over the time since the
  previous one (0.5–10 s), with Android's native marker animation. The camera
  frames the route and stops and does not move with the car.
- None of this calls Google. Moving a marker on the phone is free.
- A driver move never re-fetches the route: the server keeps one route per
  pool and phase. If a route arrives without a road line (Google failed), the
  apps ask again every 2 minutes, and the server keeps such a route for 90 s,
  so retries don't pay for a new traffic matrix each time.

**Not enabled**: traffic-layer colouring, in-app turn-by-turn voice guidance,
and hazard/closure overlays.

The polyline comes from `routePolyline` / `routeCoordinates` in the
`combined-route` response. If those are missing the map shows just the pins:
the app never asks Google for a route itself.

### Enabling the traffic overlay

Pass `showsTraffic` to the native map in `GoogleMapView.tsx`. It only renders
in a custom dev client or a production build — Expo Go does not run the native
map at all. See [expo-go-maps.md](./expo-go-maps.md).

## Deep links — free

Opening the route in the Google Maps app costs **nothing**: the server only
builds a URL string. No Directions or Routes call is made.

| Endpoint | Returns |
|---|---|
| `GET /api/pools/:poolId/navigation-link` | Link for a pool's full stop sequence |
| `POST /api/navigation/deep-link` | Link for arbitrary origin/destination/waypoints |

Once open, Google Maps handles traffic visualisation, turn-by-turn, rerouting
and live ETA — none of it billed to this project.

Built by `generateNavigationDeepLink`, `generateViewRouteDeepLink` and
`generatePlatformNavigationLinks` in
`Server/src/services/googleMaps.service.ts`. `platformLinks` carries two
links: `universal` (`https://www.google.com/maps/dir/?api=1…`) and `android`.
With waypoints the Android link is the universal URL, because the
`google.navigation:` intent silently drops waypoints. Single-destination links
use the intent for direct turn-by-turn navigation.

## What does cost money

Only the server's Directions and Routes API calls. See
[../architecture/server.md](../architecture/server.md#google-maps-cost-model)
for the caching and de-duplication rules, and
[../architecture/combined-route.md](../architecture/combined-route.md) for why a
pool needs just two billed calls per phase.

## Setup

- API keys and Android signing: [google-maps-setup.md](./google-maps-setup.md)
- Expo Go limitations: [expo-go-maps.md](./expo-go-maps.md)
- Location permissions: [app-permissions.md](./app-permissions.md)

## Stops and navigation on the stored order

The apps draw no route lines: the rider and driver maps show numbered stop pins (`StopMarker`) in the pool's stored order, plus the gliding driver car. Trip screens fetch `GET /api/pools/:id/route` when the pool status or `updated_at` changes (and, in the driver app, after each stop action) — never because the driver moved. The driver's main button opens the next stop in Google Maps with no origin (turn-by-turn from the phone); "Whole trip" opens every remaining stop. Riders open the overview link.
