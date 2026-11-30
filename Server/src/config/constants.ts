import { PoolStatus, RideStatus, VehicleType } from '../types';
import { H3_RESOLUTION } from '../utils/h3.utils';

export const CONSTANTS = {
  VEHICLE_TYPES: {
    CAR: 'CAR' as VehicleType,
    CNG: 'CNG' as VehicleType,
  },
  // App-wide passenger capacity per vehicle type. Every pool, instant or
  // advance, is sized from this - never from a client-supplied value.
  VEHICLE_CAPACITY: {
    CNG: 2,
    CAR: 3,
  } as Record<VehicleType, number>,
  // Exactly the values rides_status_check allows. Nothing else will store.
  RIDE_STATUS: {
    CREATING_POOL: 'CREATING_POOL' as RideStatus,
    PENDING: 'PENDING' as RideStatus,
    MATCHED: 'MATCHED' as RideStatus,
    WAITING_FOR_DRIVER: 'WAITING_FOR_DRIVER' as RideStatus,
    IN_PROGRESS: 'IN_PROGRESS' as RideStatus,
    COMPLETED: 'COMPLETED' as RideStatus,
    CANCELLED: 'CANCELLED' as RideStatus,
  },
  POOL_STATUS: {
    SCHEDULED: 'SCHEDULED' as PoolStatus,
    WAITING_FOR_RIDERS: 'WAITING_FOR_RIDERS' as PoolStatus,
    WAITING_FOR_DRIVER: 'WAITING_FOR_DRIVER' as PoolStatus,
    DRIVER_ASSIGNED: 'DRIVER_ASSIGNED' as PoolStatus,
    READY_TO_START: 'READY_TO_START' as PoolStatus,
    STARTED: 'STARTED' as PoolStatus,
    COMPLETED: 'COMPLETED' as PoolStatus,
    CANCELLED: 'CANCELLED' as PoolStatus,
  },
  MIN_PASSENGERS: 2,
  H3: H3_RESOLUTION,
};