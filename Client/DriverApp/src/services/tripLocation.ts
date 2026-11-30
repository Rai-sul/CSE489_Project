import * as ExpoLocation from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { driverService } from './driver.service';
import { throttleLatest } from '../utils/throttleLatest';
import type { Location } from '../types';

/**
 * Shares the driver's position with the server during a trip, including while
 * the app is in the background (the trip screen's Navigate button opens
 * Google Maps on top of it).
 *
 * The trip screen's GPS watcher and the background task below feed one
 * app-wide sender, so the server gets at most one position every 10 s
 * whichever of them reported it. Riders see the car glide between updates.
 */

export const TRIP_LOCATION_TASK = 'driver-trip-location';

const SEND_INTERVAL_MS = 10_000;

const sender = throttleLatest((location: Location) => {
  driverService.updateLocation(location).catch(() => {});
}, SEND_INTERVAL_MS);

export function sendTripLocation(location: Location): void {
  sender.push(location);
}

type LocationTaskBody = TaskManager.TaskManagerTaskBody<{ locations?: ExpoLocation.LocationObject[] }>;

// Must run at module load, outside React: Android may deliver a location to
// this task after starting the app in the background (see index.ts).
TaskManager.defineTask(TRIP_LOCATION_TASK, async ({ data, error }: LocationTaskBody) => {
  if (error) return;
  const locations = data?.locations ?? [];
  if (locations.length === 0) return;
  const newest = locations.reduce((latest, fix) => (fix.timestamp > latest.timestamp ? fix : latest));
  sendTripLocation({ latitude: newest.coords.latitude, longitude: newest.coords.longitude });
});

// Start and stop run one at a time, in call order, so a stop requested while
// a start is still in progress (or the reverse) cannot leave the wrong state.
let pendingOperation: Promise<unknown> = Promise.resolve();
function inOrder<T>(operation: () => Promise<T>): Promise<T> {
  const result = pendingOperation.then(operation, operation);
  pendingOperation = result.catch(() => undefined);
  return result;
}

/**
 * Starts background location updates for the current trip. Runs as a
 * foreground service with a notification, which needs only the "while using
 * the app" permission. Asks for a fix every 10 s even when the car is
 * stopped: Android pauses JS timers in the background, so the newest
 * position is sent when the next fix arrives rather than by a timer.
 *
 * Resolves false when the service cannot start; the trip screen's own GPS
 * watcher still sends while the app is open.
 */
export function startTripLocationUpdates(): Promise<boolean> {
  return inOrder(async () => {
    try {
      await ExpoLocation.startLocationUpdatesAsync(TRIP_LOCATION_TASK, {
        accuracy: ExpoLocation.Accuracy.High,
        timeInterval: SEND_INTERVAL_MS,
        distanceInterval: 0,
        foregroundService: {
          notificationTitle: 'Trip in progress',
          notificationBody: 'Sharing your location with your riders.',
          notificationColor: '#3B82F6',
        },
      });
      return true;
    } catch (error) {
      console.log('[TripLocation] Background location could not start:', error);
      return false;
    }
  });
}

/** Stops the trip's background location updates, if they are running. */
export function stopTripLocationUpdates(): Promise<void> {
  return inOrder(async () => {
    sender.cancel();
    try {
      if (await ExpoLocation.hasStartedLocationUpdatesAsync(TRIP_LOCATION_TASK)) {
        await ExpoLocation.stopLocationUpdatesAsync(TRIP_LOCATION_TASK);
      }
    } catch (error) {
      console.log('[TripLocation] Background location could not stop:', error);
    }
  });
}
