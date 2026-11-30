# OSRM for RidePool

Pool matching asks OSRM for road times between a pool's stops (one `/table`
request per candidate pool). This folder builds our own OSRM servers for
Bangladesh. Only development may use the public demo server. It is for
non-commercial use, allows at most 1 request/s, has no SLA, and runs the
stock profile, which gets Dhaka's side of the road wrong (see below).

## What is here

| File | Purpose |
|---|---|
| `profiles/ridepool-car.lua` | Car profile: upstream `car.lua` plus `ridepool_rules.lua` |
| `profiles/ridepool-cng.lua` | CNG profile: the car rules, and never ways tagged `motorcycle=no` |
| `profiles/ridepool_rules.lua` | Shared rules: left-hand traffic, U-turn penalty 60 s, `is_startpoint = false` on bridges, `layer > 0` and motorways, skip BRT Line 3 |
| `build.sh` | Downloads the Geofabrik extract, builds both datasets, (re)starts both servers |
| `../scripts/osrm-smoke.ts` | Smoke test, run after every rebuild |

The profiles wrap `car.lua` from **osrm-backend v26.9.0**, the latest release
on 2026-09-27. They rely on `setup()` returning `properties.left_hand_driving`
and `properties.u_turn_penalty`, and on `process_way(profile, way, result, relations)`.
After an image upgrade, check that those names still exist.

## Build and run (Linux host with Docker)

```sh
cd Server/osrm
./build.sh /srv/osrm          # about 338 MB download, then extract/partition/customize twice
```

The script:
- builds into a new directory, `/srv/osrm/bd-YYYY-MM-DD/{car,cng}`
- starts `osrm-car` on port 5000 and `osrm-cng` on port 5001 (MLD, `--max-table-size 100`)
- keeps the two newest builds

Pull the image first (`docker pull ghcr.io/project-osrm/osrm-backend:v26.9.0`)
to check that the tag exists, or set `OSRM_IMAGE`.

Then set these on the API server and restart it:

```
OSRM_CAR_URL=http://<host>:5000
OSRM_CNG_URL=http://<host>:5001
OSRM_DATASET_VERSION=bd-YYYY-MM-DD     # the build date; cached tables are keyed on it
```

## Weekly refresh

OSM changes, including one-way tags and new turn bans. Rebuild weekly, for
example with cron on Friday at 03:00 Dhaka time:

```
0 3 * * 5  cd /opt/ridepool/Server/osrm && ./build.sh /srv/osrm >> /var/log/osrm-build.log 2>&1
```

After each rebuild:
1. Bump `OSRM_DATASET_VERSION` and restart the API server.
2. Run the smoke test:
   `cd Server && npx ts-node scripts/osrm-smoke.ts http://<host>:5000`.
   All three checks must pass.

## Road rules and why

- **Left-hand traffic.** `left_hand_driving = true`. With `approaches=curb`
  the car then reaches each stop with it on the left, the rider's side. On
  one-way roads OSRM ignores `curb`, so a pin on either side stays reachable.
- **U-turns.** A 60 s penalty (upstream 20 s). OSRM turns only at junctions,
  dead ends, or mapped median openings, and obeys `no_u_turn`. Where a ban
  isn't mapped, it may turn illegally. Compare OSRM and Google leg seconds in
  the `[Match] search` log lines and adjust `U_TURN_PENALTY`.
- **Flyovers and the expressway.** `is_startpoint = false`, so a pin under
  them snaps to the road below.
- **CNG.** The Dhaka Elevated Expressway is `highway=motorway` +
  `motorcycle=no` with no toll tag (Overpass, 2026-09-27), so the CNG profile
  skips `motorcycle=no`. `exclude=toll` would not avoid it.
- **BRT Line 3.** It is tagged `highway=motorway` with **no access tags**
  (Overpass, 2026-09-27), so the stock car profile would drive on the bus
  corridor. Both profiles skip ways whose `name`/`name:en` contains
  "BRT Line 3". Re-check this if OSM adds access tags or renames it.
- **One-way roads.** `oneway=yes` and `-1` are honoured at all hours;
  `oneway:conditional` is ignored. Spot-check the one-way tags on the
  corridors you serve.

## The demo server gets the side of the road wrong

Checked 2026-09-27 on Road 11, Dhanmondi, a two-way north–south street:
- With `approaches=curb`, a pin on the west side is reached heading south
  (bearing 179°).
- A pin on the east side is reached heading north (359°).
- Leaving the west-side pin for a point 100 m behind it needs no turnaround.

So the demo server applies `curb` for **right-hand** traffic, which in Dhaka
puts every stop on the wrong side. On the demo server, `OSRM_APPROACH`
therefore defaults to `unrestricted`. On our own build it defaults to `curb`.

## Not verified here

The development machine has no Docker or Linux, so these profiles have not
been built or run yet. Build them on the host and run the smoke test before
pointing production at them.
