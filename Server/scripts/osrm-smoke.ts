/**
 * Smoke test for an OSRM server, to run after every data rebuild:
 *
 *   npx ts-node scripts/osrm-smoke.ts [url]      (default: OSRM_CAR_URL or the demo server)
 *
 * 1. Left-hand traffic: a pin on the west side of a two-way north-south street
 *    (Road 11, Dhanmondi) is reached heading north, so the rider is on the
 *    car's left. A right-hand server arrives heading south.
 * 2. Kerb-side stops: leaving that pin for a point ~100 m behind the car, on
 *    the same side, needs a turnaround; with approach=unrestricted it doesn't.
 * 3. Flyovers: a pin under the Tejgaon Link Flyover snaps to the road below.
 *    Needs our profile (is_startpoint = false on bridges); the stock profile
 *    snaps to the flyover.
 *
 * Result on the public demo server, 2026-09-27: checks 1 and 2 fail (it
 * applies curb for right-hand traffic) and check 3 snaps to an unnamed road.
 * Hence OSRM_APPROACH defaults to unrestricted there.
 */
const WEST_SIDE_PIN = [90.3735015, 23.7523158];
const START_NORTH_EAST = [90.379, 23.756];
const SAME_SIDE_BEHIND = [90.37352, 23.7514];
const UNDER_FLYOVER = [90.395863, 23.764014];

const url = (process.argv[2] || process.env.OSRM_CAR_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const get = async (path: string): Promise<any> => {
  await sleep(1100); // the demo server allows 1 request/s
  return (await fetch(`${url}${path}`, { headers: { 'User-Agent': 'RidePool osrm-smoke' } })).json();
};
const coords = (...points: number[][]) => points.map((p) => p.join(',')).join(';');

async function main() {
  const results: Array<[string, boolean, string]> = [];

  const arrival = await get(`/route/v1/driving/${coords(START_NORTH_EAST, WEST_SIDE_PIN)}?steps=true&overview=false&approaches=unrestricted;curb`);
  const steps = arrival.routes?.[0]?.legs?.[0]?.steps ?? [];
  const heading = steps[steps.length - 1]?.maneuver?.bearing_before;
  const headingNorth = typeof heading === 'number' && (heading <= 45 || heading >= 315);
  results.push(['left-hand arrival (west-side pin reached heading north)', headingNorth, `bearing_before=${heading}`]);

  const kerb = await get(`/route/v1/driving/${coords(WEST_SIDE_PIN, SAME_SIDE_BEHIND)}?overview=false&approaches=curb;curb`);
  const free = await get(`/route/v1/driving/${coords(WEST_SIDE_PIN, SAME_SIDE_BEHIND)}?overview=false&approaches=unrestricted;unrestricted`);
  const kerbMeters = kerb.routes?.[0]?.distance ?? 0;
  const freeMeters = free.routes?.[0]?.distance ?? 0;
  results.push(['turnaround when leaving towards a point behind', kerbMeters > 2 * freeMeters, `curb=${Math.round(kerbMeters)} m, unrestricted=${Math.round(freeMeters)} m`]);

  const snapped = await get(`/nearest/v1/driving/${coords(UNDER_FLYOVER)}?number=1`);
  const road = String(snapped.waypoints?.[0]?.name ?? '');
  // An unnamed road proves nothing either way, so it counts as a failure.
  results.push(['pin under a flyover snaps to the named road below (our build only)', road !== '' && !/flyover/i.test(road), `snapped to "${road}"`]);

  for (const [check, ok, detail] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}  (${detail})`);
  }
  process.exit(results.every(([, ok]) => ok) ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(2);
});
