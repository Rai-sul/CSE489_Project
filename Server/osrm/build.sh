#!/usr/bin/env bash
# Build RidePool's two OSRM datasets (car, CNG) from the latest Geofabrik
# Bangladesh extract and (re)start the servers: car on :5000, CNG on :5001.
# Needs a Linux host with Docker. See README.md.
#
# Usage: ./build.sh [data-dir]      (default /srv/osrm)
#
# Each run builds into a new dated directory, then switches the containers to
# it, so a running osrm-routed never reads files that are being rewritten.
set -euo pipefail

IMAGE=${OSRM_IMAGE:-ghcr.io/project-osrm/osrm-backend:v26.9.0}
DATA=${1:-/srv/osrm}
HERE=$(cd "$(dirname "$0")" && pwd)
STAMP=$(date +%F)
BUILD="$DATA/bd-$STAMP"

mkdir -p "$BUILD"
curl -fsSL -o "$BUILD/bangladesh-latest.osm.pbf" https://download.geofabrik.de/asia/bangladesh-latest.osm.pbf

for profile in car cng; do
  mkdir -p "$BUILD/$profile"
  cp "$BUILD/bangladesh-latest.osm.pbf" "$BUILD/$profile/bangladesh.osm.pbf"
  # Our profiles require('car') and require('ridepool_rules'), so they must
  # sit next to car.lua and lib/ inside the image.
  docker run --rm -v "$BUILD/$profile:/data" -v "$HERE/profiles:/ridepool:ro" "$IMAGE" \
    sh -c "cp /ridepool/*.lua /opt/ && osrm-extract -p /opt/ridepool-$profile.lua /data/bangladesh.osm.pbf"
  docker run --rm -v "$BUILD/$profile:/data" "$IMAGE" osrm-partition /data/bangladesh.osrm
  docker run --rm -v "$BUILD/$profile:/data" "$IMAGE" osrm-customize /data/bangladesh.osrm
  rm "$BUILD/$profile/bangladesh.osm.pbf"
done
rm "$BUILD/bangladesh-latest.osm.pbf"

start() {
  local name=$1 port=$2 dir=$3
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --restart unless-stopped -p "$port:5000" -v "$dir:/data" "$IMAGE" \
    osrm-routed --algorithm mld --max-table-size 100 /data/bangladesh.osrm
}
start osrm-car 5000 "$BUILD/car"
start osrm-cng 5001 "$BUILD/cng"

# Keep the two newest builds; older ones are no longer mounted.
ls -1d "$DATA"/bd-* | sort | head -n -2 | xargs -r rm -rf

echo "Built $BUILD. Set OSRM_DATASET_VERSION=bd-$STAMP on the API server and restart it."
