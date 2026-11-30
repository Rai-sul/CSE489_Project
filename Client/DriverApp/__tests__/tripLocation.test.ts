/**
 * Sharing the driver's position during a trip, including while the app is in
 * the background (e.g. after the driver taps Navigate and Google Maps opens).
 */
type Fix = { coords: { latitude: number; longitude: number }; timestamp: number };
type TaskBody = { data?: { locations?: Fix[] }; error?: { message: string } | null };

const mockDefineTask = jest.fn();
jest.mock('expo-task-manager', () => ({
  defineTask: (...args: unknown[]) => mockDefineTask(...args),
}));

const mockStartUpdates = jest.fn();
const mockStopUpdates = jest.fn();
const mockHasStartedUpdates = jest.fn();
jest.mock('expo-location', () => ({
  Accuracy: { High: 4 },
  startLocationUpdatesAsync: (...args: unknown[]) => mockStartUpdates(...args),
  stopLocationUpdatesAsync: (...args: unknown[]) => mockStopUpdates(...args),
  hasStartedLocationUpdatesAsync: (...args: unknown[]) => mockHasStartedUpdates(...args),
}));

const mockUpdateLocation = jest.fn();
jest.mock('../src/services/driver.service', () => ({
  driverService: { updateLocation: (...args: unknown[]) => mockUpdateLocation(...args) },
}));

const A = { latitude: 23.8103, longitude: 90.4125 };
const B = { latitude: 23.8111, longitude: 90.4131 };

// A fresh copy of the module per test: it keeps one app-wide sender.
function loadTripLocation() {
  let tripLocation!: typeof import('../src/services/tripLocation');
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    tripLocation = require('../src/services/tripLocation');
  });
  const [taskName, handler] = mockDefineTask.mock.calls[mockDefineTask.mock.calls.length - 1];
  return { ...tripLocation, taskName: taskName as string, runTask: (body: TaskBody) => handler(body) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('trip location sharing', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockDefineTask.mockReset();
    mockStartUpdates.mockReset().mockResolvedValue(undefined);
    mockStopUpdates.mockReset().mockResolvedValue(undefined);
    mockHasStartedUpdates.mockReset().mockResolvedValue(true);
    mockUpdateLocation.mockReset().mockResolvedValue({ success: true });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('starts the same task it defined when the app loaded', async () => {
    const { startTripLocationUpdates, taskName } = loadTripLocation();

    await expect(startTripLocationUpdates()).resolves.toBe(true);

    expect(typeof taskName).toBe('string');
    expect(mockStartUpdates).toHaveBeenCalledWith(taskName, expect.anything());
  });

  it('asks for a fix every 10 s, even when the car is stopped, through a foreground service', async () => {
    const { startTripLocationUpdates } = loadTripLocation();

    await startTripLocationUpdates();

    expect(mockStartUpdates).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      accuracy: 4,
      timeInterval: 10_000,
      distanceInterval: 0,
      foregroundService: expect.objectContaining({
        notificationTitle: expect.any(String),
        notificationBody: expect.stringContaining('riders'),
      }),
    }));
  });

  it('sends the newest position the background task receives', () => {
    const { runTask } = loadTripLocation();

    runTask({ data: { locations: [{ coords: B, timestamp: 2_000 }, { coords: A, timestamp: 1_000 }] } });

    expect(mockUpdateLocation).toHaveBeenCalledTimes(1);
    expect(mockUpdateLocation).toHaveBeenCalledWith(B);
  });

  it('ignores task errors and empty batches', () => {
    const { runTask } = loadTripLocation();

    runTask({ error: { message: 'Location services are disabled' } });
    runTask({ data: { locations: [] } });
    runTask({});

    expect(mockUpdateLocation).not.toHaveBeenCalled();
  });

  it('sends at most once per 10 s whether the screen or the background task reported the position', () => {
    const { sendTripLocation, runTask } = loadTripLocation();

    sendTripLocation(A);
    jest.advanceTimersByTime(3_000);
    runTask({ data: { locations: [{ coords: B, timestamp: 3_000 }] } });

    expect(mockUpdateLocation.mock.calls).toEqual([[A]]);

    jest.advanceTimersByTime(7_000);

    expect(mockUpdateLocation.mock.calls).toEqual([[A], [B]]);
  });

  it('reports false instead of throwing when the task cannot start', async () => {
    mockStartUpdates.mockRejectedValue(new Error('Foreground service cannot be started'));
    const { startTripLocationUpdates } = loadTripLocation();

    await expect(startTripLocationUpdates()).resolves.toBe(false);
  });

  it('stops the task only when it is running, and drops a position still waiting', async () => {
    const { stopTripLocationUpdates, sendTripLocation, taskName } = loadTripLocation();

    sendTripLocation(A);
    sendTripLocation(B);
    await stopTripLocationUpdates();
    jest.advanceTimersByTime(60_000);

    expect(mockStopUpdates).toHaveBeenCalledWith(taskName);
    expect(mockUpdateLocation.mock.calls).toEqual([[A]]);

    mockStopUpdates.mockClear();
    mockHasStartedUpdates.mockResolvedValue(false);
    await stopTripLocationUpdates();

    expect(mockStopUpdates).not.toHaveBeenCalled();
  });

  it('does not throw when stopping fails', async () => {
    mockStopUpdates.mockRejectedValue(new Error('Task not found'));
    const { stopTripLocationUpdates } = loadTripLocation();

    await expect(stopTripLocationUpdates()).resolves.toBeUndefined();
  });

  it('runs start and stop in the order they were called', async () => {
    const running = deferred<boolean>();
    mockHasStartedUpdates.mockReturnValueOnce(running.promise);
    const { startTripLocationUpdates, stopTripLocationUpdates } = loadTripLocation();

    const stopping = stopTripLocationUpdates();
    const starting = startTripLocationUpdates();
    await Promise.resolve();

    expect(mockStartUpdates).not.toHaveBeenCalled();

    running.resolve(true);
    await stopping;
    await starting;

    expect(mockStopUpdates).toHaveBeenCalled();
    expect(mockStartUpdates).toHaveBeenCalled();
    expect(mockStopUpdates.mock.invocationCallOrder[0])
      .toBeLessThan(mockStartUpdates.mock.invocationCallOrder[0]);
  });
});
