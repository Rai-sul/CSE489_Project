import { describe, it, expect } from 'vitest';
import {
  NEW_RIDER_ID,
  enumerateOrders,
  evaluateOrder,
  passesDelayRule,
  findBestOrder,
  applyTraffic,
  activeWindow,
  resolveRules,
  compareMatches,
  isValidStopOrder,
  defaultStopOrder,
  toStoredStops,
  parseStoredStops,
  MatchRules,
  RiderPoints,
} from '../../src/utils/stopOrder';
import { LegTable, MatchResult, Stop } from '../../src/types';
import { MatchingConfig } from '../../src/config/matching';

/**
 * The insertion engine is pure: a directed table in, the best valid stop
 * order out. Every table below is written by hand so the expected order and
 * numbers can be checked on paper.
 *
 * Point layout for the two-rider tables: 0 = existing rider's pickup (E+),
 * 1 = existing rider's drop-off (E-), 2 = new rider's pickup (N+),
 * 3 = new rider's drop-off (N-).
 */

const BASE: MatchRules = { maxExtraSeconds: 420, maxExtraPercent: 25, maxAddedDrivingPercent: 75 };
const E: RiderPoints = { rideId: 'E', pickup: 0, dropoff: 1 };
const N: RiderPoints = { rideId: NEW_RIDER_ID, pickup: 2, dropoff: 3 };

const P = (rideId: string): Stop => ({ rideId, type: 'PICKUP' });
const D = (rideId: string): Stop => ({ rideId, type: 'DROPOFF' });
const table = (durations: (number | null)[][], distances?: (number | null)[][]): LegTable => ({
  durations,
  distances: distances ?? durations.map((row) => row.map((cell) => (cell === null ? null : cell * 10))),
});

// E+ N+ E- N- is fastest (1150 s) but adds 7600 m > 75 % of 10 000 m.
// E+ N+ N- E- is slower (1240 s) and adds only 2400 m, so it wins.
const ADDED_DRIVING = table(
  [
    [0, 1000, 100, 1100],
    [800, 0, 900, 100],
    [300, 950, 0, 1000],
    [900, 140, 700, 0],
  ],
  [
    [0, 10000, 1000, 11000],
    [8000, 0, 9000, 7100],
    [3000, 9500, 0, 10000],
    [9000, 1400, 7000, 0],
  ]
);

// Same, except N- → E- costs 400 s, so E+ N+ N- E- now delays E by 500 s.
// Nothing is valid at 75 %; E+ N+ E- N- (added 7600 m) becomes valid at 80 %.
const ADDED_DRIVING_BORDER = table(
  [
    [0, 1000, 100, 1100],
    [800, 0, 900, 100],
    [300, 950, 0, 1000],
    [900, 400, 700, 0],
  ],
  ADDED_DRIVING.distances
);

// Mirpur 10 → Karwan Bazar pool, new rider Mirpur 10 → Gulshan 1: the fastest
// order (E+ N+ E- N-, 2810 s) keeps the new rider 1250 s over their solo time.
const RIDER_DELAY = table(
  [
    [0, 1500, 60, 1500],
    [1450, 0, 1450, 1300],
    [60, 1450, 0, 1500],
    [1600, 1300, 1600, 0],
  ],
  [
    [0, 12000, 300, 12500],
    [11000, 0, 11000, 10000],
    [300, 11500, 0, 12000],
    [13000, 10000, 13000, 0],
  ]
);

// Long trips: the minutes cap binds. E+ N+ N- E- delays E by 450 s (7.5 min).
const MINUTES_BORDER = table(
  [
    [0, 3000, 300, 2800],
    [800, 0, 2600, 800],
    [300, 3500, 0, 2400],
    [2900, 750, 1600, 0],
  ],
  [
    [0, 30000, 3000, 28000],
    [8000, 0, 26000, 8000],
    [3000, 35000, 0, 24000],
    [29000, 7500, 16000, 0],
  ]
);

// Short trips: the percent cap binds. E+ N+ N- E- delays E by 330 s = 27.5 %.
const PERCENT_BORDER = table(
  [
    [0, 1200, 100, 1100],
    [800, 0, 800, 500],
    [100, 1500, 0, 900],
    [900, 530, 900, 0],
  ],
  [
    [0, 12000, 1000, 11000],
    [8000, 0, 8000, 5000],
    [1000, 15000, 0, 9000],
    [9000, 5300, 9000, 0],
  ]
);

// Directed pair: only N+ → E- and E- → N+ differ between the two tables.
const oneWay = (d21: number, d12: number) =>
  table([
    [0, 500, 100, 600],
    [500, 0, d12, 100],
    [150, d21, 0, 500],
    [600, 100, 500, 0],
  ]);

// Riders on one road, driving forward costs 100 s/km, backward 300 s/km.
// Positions (km): E+ 1, E- 6, N+ 0, N- 5, so the new rider is picked up first.
const LINE_POSITIONS = [1, 6, 0, 5];
const line = (positions: number[]): LegTable => ({
  durations: positions.map((from) => positions.map((to) => (to >= from ? (to - from) * 100 : (from - to) * 300))),
  distances: positions.map((from) => positions.map((to) => Math.abs(to - from) * 1000)),
});

const CFG: MatchingConfig = {
  maxExtraMinutes: 7,
  maxExtraPercent: 25,
  maxAddedDrivingPercent: 75,
  trafficWindows: [
    { name: 'office-morning', days: ['SAT', 'SUN', 'MON', 'TUE', 'WED', 'THU'], from: '08:00', to: '10:30', maxExtraMinutes: 10, maxExtraPercent: 35 },
    { name: 'office-evening', days: ['SAT', 'SUN', 'MON', 'TUE', 'WED', 'THU'], from: '17:00', to: '20:00', maxExtraMinutes: 10, maxExtraPercent: 35 },
  ],
  osrmScreenFactor: 1.5,
  googleFinalists: 5,
  trafficCheck: true,
  googleReuseSeconds: 180,
  shortlistRing: 2,
  osrmCandidates: 8,
};
const SUNDAY_0845_DHAKA = new Date('2026-09-27T02:45:00Z');
const FRIDAY_0900_DHAKA = new Date('2026-10-02T03:00:00Z');
const SUNDAY_1030_DHAKA = new Date('2026-09-27T04:30:00Z');

describe('enumerateOrders', () => {
  it.each([
    [['A'], 1],
    [['A', 'B'], 6],
    [['A', 'B', 'C'], 90],
  ])('lists every order for %j (%i)', (rideIds, count) => {
    const orders = enumerateOrders(rideIds);
    expect(orders).toHaveLength(count);
    expect(new Set(orders.map((order) => JSON.stringify(order))).size).toBe(count);
    for (const order of orders) {
      expect(isValidStopOrder(order, rideIds)).toBe(true);
    }
  });

  it('refuses more than three riders', () => {
    expect(() => enumerateOrders(['A', 'B', 'C', 'D'])).toThrow();
  });
});

describe('evaluateOrder', () => {
  it('sums the legs and times each rider along the order', () => {
    const evaluation = evaluateOrder([P('E'), P(NEW_RIDER_ID), D(NEW_RIDER_ID), D('E')], [E, N], ADDED_DRIVING);
    expect(evaluation).toEqual({
      stops: [P('E'), P(NEW_RIDER_ID), D(NEW_RIDER_ID), D('E')],
      legDurations: [100, 1000, 140],
      legDistances: [1000, 10000, 1400],
      totalDurationSeconds: 1240,
      totalDistanceMeters: 12400,
      riders: [
        { rideId: 'E', soloDurationSeconds: 1000, pooledDurationSeconds: 1240, extraSeconds: 240 },
        { rideId: NEW_RIDER_ID, soloDurationSeconds: 1000, pooledDurationSeconds: 1000, extraSeconds: 0 },
      ],
    });
  });

  it('returns null when a leg has no road route', () => {
    const broken = table([
      [0, 1000, null, 1100],
      [800, 0, 900, 100],
      [300, 950, 0, 1000],
      [900, 140, 700, 0],
    ]);
    expect(evaluateOrder([P('E'), P(NEW_RIDER_ID), D(NEW_RIDER_ID), D('E')], [E, N], broken)).toBeNull();
  });

  it('returns null when a rider has no solo route', () => {
    const noSolo = table([
      [0, 1000, 100, 1100],
      [800, 0, 900, 100],
      [300, 950, 0, null],
      [900, 140, 700, 0],
    ]);
    expect(evaluateOrder([P(NEW_RIDER_ID), P('E'), D('E'), D(NEW_RIDER_ID)], [E, N], noSolo)).toBeNull();
  });
});

describe('passesDelayRule', () => {
  const timing = (solo: number, pooled: number) => ({
    rideId: 'E',
    soloDurationSeconds: solo,
    pooledDurationSeconds: pooled,
    extraSeconds: pooled - solo,
  });

  it('uses 25 % when it is below 7 minutes', () => {
    expect(passesDelayRule(timing(1200, 1500), BASE)).toBe(true); // 300 s = 25 %
    expect(passesDelayRule(timing(1200, 1501), BASE)).toBe(false);
  });

  it('uses 7 minutes when it is below 25 %', () => {
    expect(passesDelayRule(timing(2400, 2820), BASE)).toBe(true); // 420 s
    expect(passesDelayRule(timing(2400, 2821), BASE)).toBe(false);
  });
});

describe('findBestOrder', () => {
  it('skips the fastest order when it adds too much driving', () => {
    const result = findBestOrder([E], N, ADDED_DRIVING, BASE);
    expect(result.valid).toBe(true);
    expect(result.best?.stops).toEqual([P('E'), P(NEW_RIDER_ID), D(NEW_RIDER_ID), D('E')]);
    expect(result.baselineDistanceMeters).toBe(10000);
    expect(result.addedDrivingMeters).toBe(2400);
  });

  it('reports added driving when the fastest order only breaks that rule', () => {
    const result = findBestOrder([E], N, ADDED_DRIVING_BORDER, BASE);
    expect(result).toMatchObject({ valid: false, rejectionReason: 'EXCESSIVE_ADDITIONAL_DRIVING', best: null });
  });

  it('reports rider delay when the fastest order keeps a rider too long', () => {
    const result = findBestOrder([E], N, RIDER_DELAY, BASE);
    expect(result).toMatchObject({ valid: false, rejectionReason: 'EXCESSIVE_RIDER_DELAY', best: null });
  });

  it('reports no road route when no order can be driven', () => {
    const unreachable = table([
      [0, 1000, null, null],
      [800, 0, null, null],
      [null, null, 0, 1000],
      [null, null, 700, 0],
    ]);
    expect(findBestOrder([E], N, unreachable, BASE)).toMatchObject({ valid: false, rejectionReason: 'NO_ROAD_ROUTE' });
  });

  it('uses each directed cell only in its own direction', () => {
    expect(findBestOrder([E], N, oneWay(100, 900), BASE_LOOSE()).best?.stops)
      .toEqual([P('E'), P(NEW_RIDER_ID), D('E'), D(NEW_RIDER_ID)]);
    expect(findBestOrder([E], N, oneWay(900, 100), BASE_LOOSE()).best?.stops)
      .toEqual([P('E'), P(NEW_RIDER_ID), D(NEW_RIDER_ID), D('E')]);
  });

  it('can pick up the new rider before the pool creator', () => {
    const result = findBestOrder([E], N, line(LINE_POSITIONS), BASE);
    expect(result.best?.stops).toEqual([P(NEW_RIDER_ID), P('E'), D(NEW_RIDER_ID), D('E')]);
    expect(result.addedDrivingMeters).toBe(1000);
  });

  it('orders three riders on one road front to back', () => {
    // E1 0→10 km, E2 2→12 km, new rider 4→14 km, all forward.
    const riders: RiderPoints[] = [
      { rideId: 'E1', pickup: 0, dropoff: 1 },
      { rideId: 'E2', pickup: 2, dropoff: 3 },
    ];
    const newRider: RiderPoints = { rideId: NEW_RIDER_ID, pickup: 4, dropoff: 5 };
    const result = findBestOrder(riders, newRider, line([0, 10, 2, 12, 4, 14]), BASE);
    expect(result.best?.stops).toEqual([P('E1'), P('E2'), P(NEW_RIDER_ID), D('E1'), D('E2'), D(NEW_RIDER_ID)]);
    expect(result.baselineDistanceMeters).toBe(12000);
    expect(result.addedDrivingMeters).toBe(2000);
  });

  it.each([
    ['MINUTES_BORDER', MINUTES_BORDER, { maxExtraMinutes: 8 }],
    ['PERCENT_BORDER', PERCENT_BORDER, { maxExtraPercent: 30 }],
    ['ADDED_DRIVING_BORDER', ADDED_DRIVING_BORDER, { maxAddedDrivingPercent: 80 }],
  ])('%s is refused on the defaults and accepted once its rule is raised', (_name, legTable, change) => {
    const before = resolveRules(CFG, FRIDAY_0900_DHAKA, 'osrm-final').rules;
    const after = resolveRules({ ...CFG, ...change }, FRIDAY_0900_DHAKA, 'osrm-final').rules;
    expect(findBestOrder([E], N, legTable, before).valid).toBe(false);
    expect(findBestOrder([E], N, legTable, after).valid).toBe(true);
  });
});

function BASE_LOOSE(): MatchRules {
  return { maxExtraSeconds: 100000, maxExtraPercent: 1000, maxAddedDrivingPercent: 1000 };
}

describe('applyTraffic', () => {
  const osrmOrder = () => evaluateOrder([P('E'), P(NEW_RIDER_ID), D(NEW_RIDER_ID), D('E')], [E, N], ADDED_DRIVING)!;
  const doubled = [
    { durationSeconds: 200, staticDurationSeconds: 100, distanceMeters: 1000 },
    { durationSeconds: 2000, staticDurationSeconds: 1000, distanceMeters: 10000 },
    { durationSeconds: 280, staticDurationSeconds: 140, distanceMeters: 1400 },
  ];

  it('scales solo times by the order\'s traffic ratio', () => {
    expect(applyTraffic(osrmOrder(), doubled, BASE)).toEqual({
      valid: false, // E: 2480 s pooled vs 2000 s solo = 480 s > 7 min
      totalDurationSeconds: 2480,
      riders: [
        { rideId: 'E', soloDurationSeconds: 2000, pooledDurationSeconds: 2480, extraSeconds: 480 },
        { rideId: NEW_RIDER_ID, soloDurationSeconds: 2000, pooledDurationSeconds: 2000, extraSeconds: 0 },
      ],
    });
  });

  it('accepts the same order under the office-hours limits', () => {
    const officeHours = resolveRules(CFG, SUNDAY_0845_DHAKA, 'traffic').rules;
    expect(applyTraffic(osrmOrder(), doubled, officeHours).valid).toBe(true);
  });

  it('is valid on OSRM times before traffic', () => {
    expect(osrmOrder().riders.every((t) => passesDelayRule(t, BASE))).toBe(true);
  });
});

describe('resolveRules and activeWindow', () => {
  it('matches windows in Dhaka time, not the server clock', () => {
    expect(activeWindow(CFG.trafficWindows, SUNDAY_0845_DHAKA)?.name).toBe('office-morning');
    expect(activeWindow(CFG.trafficWindows, FRIDAY_0900_DHAKA)).toBeNull();
    expect(activeWindow(CFG.trafficWindows, SUNDAY_1030_DHAKA)).toBeNull();
  });

  it('gives the window its own limits for traffic times', () => {
    expect(resolveRules(CFG, SUNDAY_0845_DHAKA, 'traffic')).toEqual({
      rules: { maxExtraSeconds: 600, maxExtraPercent: 35, maxAddedDrivingPercent: 75 },
      ruleSet: 'office-morning',
    });
  });

  it('loosens only the time limits for the OSRM screen', () => {
    expect(resolveRules(CFG, SUNDAY_0845_DHAKA, 'screen')).toEqual({
      rules: { maxExtraSeconds: 900, maxExtraPercent: 52.5, maxAddedDrivingPercent: 75 },
      ruleSet: 'office-morning+screen',
    });
    expect(resolveRules(CFG, FRIDAY_0900_DHAKA, 'screen')).toEqual({
      rules: { maxExtraSeconds: 630, maxExtraPercent: 37.5, maxAddedDrivingPercent: 75 },
      ruleSet: 'base+screen',
    });
  });

  it('never applies a window to final OSRM-only decisions', () => {
    expect(resolveRules(CFG, SUNDAY_0845_DHAKA, 'osrm-final')).toEqual({
      rules: { maxExtraSeconds: 420, maxExtraPercent: 25, maxAddedDrivingPercent: 75 },
      ruleSet: 'base',
    });
  });

  it('keeps the base value for a limit the window does not set', () => {
    const cfg = { ...CFG, trafficWindows: [{ name: 'rush', days: ['SUN' as const], from: '08:00', to: '09:00', maxExtraMinutes: 12 }] };
    expect(resolveRules(cfg, SUNDAY_0845_DHAKA, 'traffic').rules).toEqual({
      maxExtraSeconds: 720,
      maxExtraPercent: 25,
      maxAddedDrivingPercent: 75,
    });
  });
});

describe('compareMatches', () => {
  const result = (poolId: string, added: number, extras: number[], newPooled: number): MatchResult => ({
    poolId,
    valid: true,
    stopOrder: [],
    totalDistanceMeters: 0,
    totalDurationSeconds: 0,
    addedDrivingMeters: added,
    trafficChecked: false,
    riders: [
      ...extras.map((extra, i) => ({ rideId: `E${i}`, soloDurationSeconds: 600, pooledDurationSeconds: 600 + extra, extraSeconds: extra })),
      { rideId: NEW_RIDER_ID, soloDurationSeconds: 600, pooledDurationSeconds: newPooled, extraSeconds: 0 },
    ],
  });

  it('ranks by added driving, then the worst delay, then the new rider\'s time, then pool id', () => {
    const pools = [
      result('p-d', 900, [10], 700),
      result('p-c', 500, [200], 700),
      result('p-b', 500, [100], 800),
      result('p-a', 500, [100], 700),
      result('p-0', 500, [100], 700),
    ];
    expect([...pools].sort((a, b) => compareMatches(a, b)).map((p) => p.poolId))
      .toEqual(['p-0', 'p-a', 'p-b', 'p-c', 'p-d']);
  });
});

describe('stop order helpers', () => {
  it.each([
    ['a missing drop-off', [P('A'), P('B'), D('A')]],
    ['a duplicate pickup', [P('A'), P('A'), D('A'), P('B'), D('B')]],
    ['a drop-off before its pickup', [D('A'), P('A'), P('B'), D('B')]],
    ['an extra ride', [P('A'), P('B'), P('C'), D('A'), D('B'), D('C')]],
  ])('rejects %s', (_label, stops) => {
    expect(isValidStopOrder(stops as Stop[], ['A', 'B'])).toBe(false);
  });

  it('accepts a complete order', () => {
    expect(isValidStopOrder([P('B'), P('A'), D('A'), D('B')], ['A', 'B'])).toBe(true);
  });

  it('builds the default order: pickups by join time, then drop-offs', () => {
    expect(defaultStopOrder([
      { rideId: 'B', joinedAt: '2026-09-27T10:00:05Z' },
      { rideId: 'A', joinedAt: '2026-09-27T10:00:00Z' },
    ])).toEqual([P('A'), P('B'), D('A'), D('B')]);
  });

  it('stores the new rider under their real ride id', () => {
    expect(toStoredStops([P('A'), P(NEW_RIDER_ID), D(NEW_RIDER_ID), D('A')], { [NEW_RIDER_ID]: 'ride-9' })).toEqual([
      { ride_id: 'A', type: 'PICKUP' },
      { ride_id: 'ride-9', type: 'PICKUP' },
      { ride_id: 'ride-9', type: 'DROPOFF' },
      { ride_id: 'A', type: 'DROPOFF' },
    ]);
  });

  it('reads a stored order and refuses a malformed one', () => {
    const stored = [
      { ride_id: 'A', type: 'PICKUP', done_at: '2026-09-27T10:05:00Z' },
      { ride_id: 'A', type: 'DROPOFF' },
    ];
    expect(parseStoredStops(stored)).toEqual(stored);
    expect(parseStoredStops(null)).toBeNull();
    expect(parseStoredStops('[]')).toBeNull();
    expect(parseStoredStops([{ ride_id: 'A' }])).toBeNull();
    expect(parseStoredStops([{ ride_id: 'A', type: 'LUNCH' }])).toBeNull();
  });
});
