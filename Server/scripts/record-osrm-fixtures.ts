/**
 * Records the OSRM tables behind the Dhaka matching cases, once, into
 * tests/fixtures/osrm/dhaka-cases.json. The unit test replays them, so the
 * engine is checked against real road times without calling OSRM.
 *
 *   npx ts-node scripts/record-osrm-fixtures.ts
 *
 * Uses OSRM_CAR_URL (default: the public demo server, 1 request/s). Each place
 * is a fixed, well-known point snapped to its nearest road first, the way a
 * rider's pin sits on a street, so a re-recording uses the same places.
 */
import fs from 'fs';
import path from 'path';
import { parseOsrmConfig } from '../src/config/matching';
import { OsrmService } from '../src/services/osrm.service';

const USER_AGENT = 'RidePool-dev/1.0 (OSRM fixture recording)';
const PLACES: Record<string, { latitude: number; longitude: number }> = {
  mirpur10: { latitude: 23.8069, longitude: 90.3685 },
  gulshan1: { latitude: 23.7806, longitude: 90.4163 },
  karwanBazar: { latitude: 23.7505, longitude: 90.3928 },
  ibrahimpur: { latitude: 23.7975, longitude: 90.3868 },
  banani: { latitude: 23.7935, longitude: 90.4040 },
  farmgate: { latitude: 23.7575, longitude: 90.3900 },
  rampura: { latitude: 23.7614, longitude: 90.4212 },
  jamunaFuturePark: { latitude: 23.8135, longitude: 90.4245 },
  natunBazar: { latitude: 23.7975, longitude: 90.4235 },
};

// Points: existing rider pickup, existing rider drop-off, new rider pickup, new rider drop-off.
const CASES = [
  { name: 'Mirpur 10 → Gulshan 1 joining Mirpur 10 → Karwan Bazar', expect: 'reject', points: ['mirpur10', 'karwanBazar', 'mirpur10', 'gulshan1'] },
  { name: 'Ibrahimpur → Farmgate joining Banani → Farmgate', expect: 'reject', points: ['banani', 'farmgate', 'ibrahimpur', 'farmgate'] },
  { name: 'Natun Bazar pickup on Rampura → Jamuna Future Park', expect: 'accept', points: ['rampura', 'jamunaFuturePark', 'natunBazar', 'jamunaFuturePark'] },
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const getJson = async (url: string) => (await fetch(url, { headers: { 'User-Agent': USER_AGENT } })).json() as Promise<any>;

async function main() {
  const cfg = parseOsrmConfig(process.env, 'development');
  const osrm = new OsrmService(cfg);
  const places: Record<string, { latitude: number; longitude: number }> = {};

  for (const [label, point] of Object.entries(PLACES)) {
    const nearest = await getJson(`${cfg.carUrl}/nearest/v1/driving/${point.longitude},${point.latitude}?number=1`);
    const [lng, lat] = nearest.waypoints[0].location;
    places[label] = { latitude: lat, longitude: lng };
    await sleep(1100);
  }

  const cases = [];
  for (const c of CASES) {
    const table = await osrm.getTable(c.points.map((label) => places[label]), 'CAR');
    cases.push({ ...c, table });
  }

  const out = path.join(__dirname, '../tests/fixtures/osrm/dhaka-cases.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify({
    recordedAt: new Date().toISOString(),
    server: cfg.carUrl,
    approach: cfg.approach,
    places,
    cases,
  }, null, 2)}\n`);
  console.log(`Wrote ${out}`);
  // The cache and logger keep timers alive; this is a one-shot script.
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
