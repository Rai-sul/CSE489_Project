Fix Google Maps cost and key security in RidePool. Read CLAUDE.md first.

PROBLEM
The rider app (Client/CarPoolApp) calls Google's paid APIs straight from the phone: place search, place details, address lookup and directions. It uses a Google key committed to git in a public repo. Some screens also fetch the same route again on every re-render.

GOAL
The app only draws the map. The server makes the paid Google calls, as few and as cheap as possible. There is no Google key anywhere in the repo.

WORK IN 4 STEPS. After each step: run the tests, briefly tell me what changed.

1. Quick wins in the app
   - Fix the re-render bug. GoogleMapView fetches a route whenever it gets a new pickup/dropoff object, and LandingPage and RideConfirmation create new objects on every render.
   - Remove the app's own route fetching from GoogleMapView and StaticMapView, and draw only routes the server sends.
   - RideConfirmation should draw the `route` the fare-estimate response already returns; right now that route is thrown away.
   - Where there's no server route, show just the pins.
   - Stop looking up the pickup address every time the app opens. Look it up only when the rider confirms the pickup or moves the pin.
   - Delete the unused services/googleMapsService.ts and its test.

2. Get the server ready
   - Rate limits are per IP, and `trust proxy` is never set. Behind a proxy, every user shares one limit. Set `trust proxy` from config, raise the global per-IP limit (in Bangladesh many phones share one mobile IP), and add per-user limits on logged-in routes.
   - The Dockerfile starts dist/index.js, which doesn't exist. The entry point is dist/app.js.

3. Move place search to the server
   - Add /api/maps endpoints for suggestions, a place's coordinates and address lookup. Require login and rate-limit them per user.
   - Answer from the user's saved places and recent trips first, replacing the hardcoded fake "recent" lists. Only ask Google when nothing matches and the user has typed 3+ characters.
   - Use Places API (New). Take the place name from the suggestion itself, and request place details with only the `location` field (the cheapest tier). Never request `displayName`, which bills the call at the most expensive tier.
   - Add a daily cap on Google calls, per user and in total. When a cap is reached, return local results only, not an error.
   - Switch LocationSearch and DestinationSearch to these endpoints, and remove every direct Google call from the app.

4. Keys
   - Remove the hardcoded key from both app.config.js files and Client/DriverApp/.env.example.
   - Read the map key from a build-time env var that doesn't start with EXPO_PUBLIC_.
   - Give me a short checklist of the steps I must do myself (Google Cloud Console and hosting).

RULES
- Don't change H3 matching, fares or payments.
- Don't cache Google search results, place details or addresses across users; Google's terms forbid it. Only place_id may be stored. Session tokens are fine, but they save very little.
- Never run `supabase db push` or touch the live database.
- Never put a key in code, tests or docs, and never call the real Google APIs from tests.
- On the server, run `npm run test:unit`; plain `npm test` also hits the live database. If the app's jest runs 0 tests, fix that first.
- If the code doesn't match this prompt, ask me instead of guessing.

FACTS FOR THE CHECKLIST (you can't see these in the code)
- Do this now: restrict the current key to only the APIs in use, and set daily quotas. Budget alerts only send email; quotas are what stop the spending.
- Create the new keys in the same Google Cloud project. New projects can't enable the older Places/Directions APIs this app still uses.
- The Android map key is built into the app, so ship a new build before deleting the old key.
- Use two keys. The app's key allows only Maps SDK for Android, which is free, so a leak costs nothing. The server's key allows only the paid web APIs and never goes in the app.
- Host the server somewhere that never sleeps, close to Bangladesh (e.g. Singapore). A free server that sleeps makes the first search hang for up to a minute.
