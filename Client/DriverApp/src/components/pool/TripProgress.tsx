import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator, Alert, Linking, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MapViewComponent, { Marker, PROVIDER_GOOGLE, Region } from 'react-native-maps';
import StopMarker from '../map/StopMarker';
import { Phone, CheckCircle, X, Navigation, MessageCircle, Star, Clock, AlertCircle, RefreshCw, Users, User } from 'lucide-react-native';
import { Badge } from '../ui/badge';
import { usePoolRealtime } from '../../hooks/usePoolRealtime';
import { usePoolRoute } from '../../hooks/usePoolRoute';
import { useTripLocationUpdates } from '../../hooks/useTripLocationUpdates';
import { driverService } from '../../services/driver.service';
import { locationService } from '../../services/location.service';
import { sendTripLocation } from '../../services/tripLocation';
import { PassengerBillingDialog } from './PassengerBillingDialog';
import type { Pool, RouteStop } from '../../types';
import { capacityFor } from '../../config/vehicleCapacity';

interface TripProgressProps {
  poolId: string;
  initialLocation?: { lat: number; lng: number } | null;
  onComplete: () => void;
  onCancel: () => void;
}

const getErrorMessage = (error: unknown, fallback: string): string => {
  return error instanceof Error && error.message ? error.message : fallback;
};

const isValidMapCoordinate = (coordinate: { latitude: number; longitude: number }): boolean =>
  Number.isFinite(coordinate.latitude)
  && Number.isFinite(coordinate.longitude)
  && Math.abs(coordinate.latitude) <= 90
  && Math.abs(coordinate.longitude) <= 180;

export function TripProgress({ poolId, initialLocation, onComplete, onCancel }: TripProgressProps) {
  const mapRef = useRef<MapViewComponent>(null);

  // Callback for when pool is cancelled (all riders left, pool cancelled, etc.)
  const handlePoolCancelled = useCallback(() => {
    console.log('[TripProgress] Pool was cancelled, triggering onCancel');
    Alert.alert(
      'Pool Cancelled',
      'All riders have left the pool or the pool was cancelled.',
      [{ text: 'OK', onPress: onCancel }]
    );
  }, [onCancel]);

  // Real-time pool data with cancellation callback
  const {
    pool,
    passengers,
    poolStatus,
    poolCancelled,
    loading: loadingPool,
    error: poolError,
    lastUpdated,
    isConnected,
    refresh: refreshPool,
  } = usePoolRealtime(poolId, handlePoolCancelled);

  // Driver location state (from device GPS)
  const [driverLocation, setDriverLocation] = useState<{ lat: number; lng: number } | null>(
    initialLocation || null
  );
  const [region, setRegion] = useState<Region>({
    latitude: initialLocation?.lat || 23.7805,
    longitude: initialLocation?.lng || 90.4258,
    latitudeDelta: 0.02,
    longitudeDelta: 0.02,
  });

  // Passenger completion tracking
  const [billingPassenger, setBillingPassenger] = useState<Pool['passengers'][0] | null>(null);
  const [billingEarnings, setBillingEarnings] = useState(0);
  const [billingDistance, setBillingDistance] = useState(0);

  // Navigation link state
  const [loadingNavLink, setLoadingNavLink] = useState(false);

  // The stored stop order; refreshed after each stop the driver marks done.
  const { route: tripRoute, loading: loadingTripRoute, error: routeError, refresh: refreshRoute } = usePoolRoute(poolId, poolStatus, pool?.updated_at);
  const nextStop = tripRoute?.stops.find((stop) => !stop.done) ?? null;
  const allStopsDone = !!tripRoute && tripRoute.stops.length > 0 && !nextStop;
  const [markingStop, setMarkingStop] = useState(false);
  // Road minutes for the whole trip, when the server has them.
  const routeDurationMinutes = tripRoute?.totals?.durationMinutes;
  const stopCoordinates = useMemo(
    () => (tripRoute?.stops ?? []).map((stop) => stop.location).filter(isValidMapCoordinate),
    [tripRoute]
  );

  // Keeps sharing the driver's position while the app is in the background,
  // e.g. after Navigate opens Google Maps on top of this screen.
  useTripLocationUpdates(true);

  // Watch driver's location via GPS. The driver's own map follows every fix;
  // the server gets at most one every 10 s (shared with the background task),
  // which is all riders need.
  useEffect(() => {
    let subscription: { remove: () => void } | null = null;
    let unmounted = false;

    const startWatching = async () => {
      try {
        const watch = await locationService.watchLocation(
          (location) => {
            const newLoc = { lat: location.latitude, lng: location.longitude };
            setDriverLocation(newLoc);
            sendTripLocation(location);
          },
          { distanceInterval: 20, timeInterval: 5000 }
        );
        if (unmounted) {
          watch.remove();
        } else {
          subscription = watch;
        }
      } catch (error) {
        console.log('[TripProgress] Error watching location:', error);
      }
    };

    startWatching();

    return () => {
      unmounted = true;
      if (subscription) {
        subscription.remove();
      }
    };
  }, []);

  // Update map region when driver location changes
  useEffect(() => {
    if (driverLocation && mapRef.current && stopCoordinates.length < 2) {
      mapRef.current.animateToRegion({
        latitude: driverLocation.lat,
        longitude: driverLocation.lng,
        latitudeDelta: 0.015,
        longitudeDelta: 0.015,
      }, 500);
    }
  }, [driverLocation, stopCoordinates.length]);

  useEffect(() => {
    if (!mapRef.current || stopCoordinates.length < 2) return;
    mapRef.current.fitToCoordinates(stopCoordinates, {
      edgePadding: { top: 60, right: 40, bottom: 60, left: 40 },
      animated: true,
    });
  }, [stopCoordinates]);

  // Opens a Google Maps link from /navigation-link: the next stop by default
  // (turn-by-turn from the phone), or every remaining stop.
  const openNavigation = useCallback(async (which: 'nextStop' | 'wholeTrip') => {
    if (!poolId) return;
    setLoadingNavLink(true);
    try {
      const response = await driverService.getNavigationLink(poolId);
      const links = response.success ? response.data?.links : null;
      const urls = which === 'nextStop'
        ? [links?.nextStop?.android, links?.nextStop?.universal]
        : [links?.wholeTrip];
      for (const url of urls) {
        if (url && (await Linking.canOpenURL(url))) {
          await Linking.openURL(url);
          return;
        }
      }
      Alert.alert('Navigation', allStopsDone ? 'Every stop is done.' : 'Could not open Google Maps.');
    } catch (error) {
      console.error('[TripProgress] Error opening navigation:', error);
      Alert.alert('Error', 'Failed to open Google Maps.');
    } finally {
      setLoadingNavLink(false);
    }
  }, [poolId, allStopsDone]);
  const handleStartNavigation = useCallback(() => openNavigation('nextStop'), [openNavigation]);

  // The one button on the next stop: record it on the server, then reload the stops.
  const handleStopDone = async (stop: RouteStop) => {
    setMarkingStop(true);
    try {
      const response = stop.type === 'PICKUP'
        ? await driverService.markPickup(stop.userId)
        : await driverService.markDropoff(stop.userId);
      if (!response.success) {
        Alert.alert('Could not update the stop', response.message || 'Please try again.');
        return;
      }
      if (stop.type === 'DROPOFF' && passengers.length > 0) {
        const passenger = passengers.find((p) => p.user_id === stop.userId);
        if (passenger) {
          setBillingPassenger(passenger);
          setBillingEarnings(Math.round((pool?.total_earnings || 0) / passengers.length));
          setBillingDistance(Number(((pool?.nearest_pickup_km || 0) / passengers.length).toFixed(1)));
        }
      }
      refreshRoute();
    } catch (error) {
      Alert.alert('Could not update the stop', getErrorMessage(error, 'Please try again.'));
    } finally {
      setMarkingStop(false);
    }
  };

  const handleCompletePool = async () => {
    try {
      await driverService.completeRide();
      onComplete();
    } catch (error) {
      Alert.alert('Error', 'Failed to complete ride.');
    }
  };

  const [isCancellingRide, setIsCancellingRide] = useState(false);

  const handleCancelRide = () => {
    Alert.alert(
      'Cancel Ride',
      'Are you sure you want to cancel this ride? Passengers will be notified and a new driver will be searched.',
      [
        { text: 'No', style: 'cancel' },
        {
          text: 'Yes, Cancel',
          style: 'destructive',
          onPress: async () => {
            setIsCancellingRide(true);
            try {
              // Call server to unassign driver from pool
              const response = await driverService.unassignFromPool(poolId);
              if (response.success) {
                Alert.alert('Cancelled', 'You have been unassigned from this pool.', [
                  { text: 'OK', onPress: onCancel }
                ]);
              } else {
                const errorMsg = typeof response.error === 'string' 
                  ? response.error 
                  : response.error?.message || 'Failed to cancel';
                throw new Error(errorMsg);
              }
            } catch (error) {
              console.error('[TripProgress] Failed to unassign from pool:', error);
              Alert.alert('Error', getErrorMessage(error, 'Failed to cancel ride. Please try again.'));
            } finally {
              setIsCancellingRide(false);
            }
          },
        },
      ]
    );
  };

  // Complete Pool unlocks once every stop of the stored order is done.
  const allCompleted = allStopsDone;

  const getStatusText = () => {
    switch (poolStatus) {
      case 'WAITING_FOR_DRIVER': return 'Waiting for driver...';
      case 'READY_TO_START': return 'Driver is on the way';
      case 'STARTED': return 'Trip in progress';
      case 'COMPLETED': return 'Trip completed';
      case 'CANCELLED': return 'Ride cancelled';
      default: return 'Active ride';
    }
  };

  const centerOnLocation = () => {
    if (driverLocation && mapRef.current) {
      mapRef.current.animateToRegion({
        latitude: driverLocation.lat,
        longitude: driverLocation.lng,
        latitudeDelta: 0.015,
        longitudeDelta: 0.015,
      }, 500);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-gray-50" edges={['top']}>
      <ScrollView className="flex-1" contentContainerStyle={{ paddingBottom: 100 }}>
        {/* Map Section — Driver location + passenger pickup/dropoff markers */}
        <View style={{ height: 300, position: 'relative' }}>
          <MapViewComponent
            ref={mapRef}
            style={StyleSheet.absoluteFillObject}
            provider={PROVIDER_GOOGLE}
            region={region}
            onRegionChangeComplete={setRegion}
            showsUserLocation={false}
            showsMyLocationButton={false}
            showsCompass={true}
            zoomEnabled={true}
            rotateEnabled={true}
            pitchEnabled={false}
          >
            {driverLocation && (
              <Marker
                coordinate={{ latitude: driverLocation.lat, longitude: driverLocation.lng }}
                title="Your Location"
                pinColor="#3b82f6"
              />
            )}
            {/* Plain pins only until the stored stops load; then each stop is its numbered badge. */}
            {!tripRoute && passengers.map((p) => (
              <React.Fragment key={p.user_id}>
                {p.pickup && (
                  <Marker
                    coordinate={{ latitude: p.pickup.lat, longitude: p.pickup.lng }}
                    title={`Pickup: ${p.name}`}
                    pinColor="#22c55e"
                  />
                )}
                {p.dropoff && (
                  <Marker
                    coordinate={{ latitude: p.dropoff.lat, longitude: p.dropoff.lng }}
                    title={`Drop-off: ${p.name}`}
                    pinColor="#ef4444"
                  />
                )}
              </React.Fragment>
            ))}
            {tripRoute?.stops.map((stop) => (
              <StopMarker
                key={`${stop.rideId}-${stop.type}`}
                coordinate={stop.location}
                label={String(stop.order)}
                kind={stop.type === 'PICKUP' ? 'pickup' : 'dropoff'}
                done={stop.done}
                title={stop.name}
              />
            ))}
          </MapViewComponent>

          {/* Status Badge */}
          <View
            style={{
              position: 'absolute',
              top: 16,
              left: 16,
              paddingHorizontal: 16,
              paddingVertical: 8,
              borderRadius: 20,
              backgroundColor: '#2563eb',
            }}
          >
            <Text style={{ color: 'white', fontWeight: '600' }}>{getStatusText()}</Text>
          </View>

          {/* ETA Badge. Not `minutes && …`: 0 would render as bare text, which crashes Android. */}
          {routeDurationMinutes !== undefined && (
            <View
              style={{
                position: 'absolute',
                top: 16,
                right: 16,
                backgroundColor: 'white',
                paddingHorizontal: 16,
                paddingVertical: 8,
                borderRadius: 20,
                borderWidth: 2,
                borderColor: '#e5e7eb',
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <Clock size={16} color="#4b5563" />
              <Text style={{ fontWeight: '600' }}>{routeDurationMinutes} mins</Text>
            </View>
          )}

          {/* Road distance and time of the whole trip */}
          {tripRoute?.totals && (
            <View
              style={{
                position: 'absolute',
                bottom: 16,
                left: 16,
                backgroundColor: 'rgba(0,0,0,0.7)',
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 12,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <Navigation size={14} color="#10b981" />
              <Text style={{ color: 'white', fontSize: 12 }}>
                {tripRoute.totals.distanceKm}km • {tripRoute.totals.durationMinutes}min
              </Text>
            </View>
          )}

          {/* Loading the stops */}
          {loadingTripRoute && (
            <View
              style={{
                position: 'absolute',
                bottom: 16,
                left: 16,
                backgroundColor: 'rgba(0,0,0,0.7)',
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 12,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <ActivityIndicator size="small" color="#10b981" />
              <Text style={{ color: 'white', fontSize: 12 }}>Loading stops...</Text>
            </View>
          )}

          {/* Center on location button */}
          <TouchableOpacity
            onPress={centerOnLocation}
            style={{
              position: 'absolute',
              bottom: 16,
              right: 16,
              width: 40,
              height: 40,
              borderRadius: 20,
              backgroundColor: 'white',
              justifyContent: 'center',
              alignItems: 'center',
              shadowColor: '#000',
              shadowOffset: { width: 0, height: 2 },
              shadowOpacity: 0.25,
              shadowRadius: 3.84,
              elevation: 5,
            }}
          >
            <Navigation size={20} color="#3b82f6" />
          </TouchableOpacity>
        </View>

        {/* Your Driver Card — Shows you are the driver */}
        <View className="mx-6 mt-4 bg-white rounded-2xl p-5 border-2 border-gray-200">
          <Text className="font-semibold mb-4">Your Driver</Text>
          <View className="flex-row items-center gap-4">
            <View className="w-16 h-16 rounded-full items-center justify-center bg-blue-100 border-2 border-white shadow-md">
              <User size={28} color="#1e40af" />
            </View>
            <View className="flex-1">
              <Text className="text-lg font-semibold">You (Driver)</Text>
              <Text className="text-sm text-gray-500 mt-1">
                {pool?.vehicle_type || 'Vehicle'} • {passengers.length} passenger{passengers.length !== 1 ? 's' : ''}
              </Text>
            </View>
            <Badge className="bg-green-100 px-3 py-1">
              <Text className="text-green-700 text-xs font-medium">Active</Text>
            </Badge>
          </View>
        </View>

        {/* Navigate Button */}
        {['READY_TO_START', 'STARTED', 'WAITING_FOR_DRIVER'].includes(poolStatus) && (
          <View className="mx-6 mt-4">
            <TouchableOpacity
              onPress={handleStartNavigation}
              disabled={loadingNavLink}
              className="w-full py-4 rounded-xl flex-row items-center justify-center gap-3 bg-blue-600"
              style={{
                shadowColor: '#2563eb',
                shadowOffset: { width: 0, height: 4 },
                shadowOpacity: 0.3,
                shadowRadius: 8,
                elevation: 6,
                opacity: loadingNavLink ? 0.7 : 1,
              }}
            >
              {loadingNavLink ? (
                <ActivityIndicator size="small" color="white" />
              ) : (
                <>
                  <Navigation size={24} color="white" />
                  <View>
                    <Text className="text-white font-bold text-lg">Navigate to next stop</Text>
                    <Text className="text-white text-xs opacity-80">{nextStop ? `${nextStop.type === 'PICKUP' ? 'Pick up' : 'Drop off'} · ${nextStop.name}` : 'Every stop is done'}</Text>
                  </View>
                </>
              )}
            </TouchableOpacity>
            <Text className="text-center text-gray-500 text-xs mt-2">
              Opens Google Maps with turn-by-turn directions to the next stop
            </Text>
          </View>
        )}

        {/* Pool Status Card */}
        <View className="mx-6 mt-4 bg-white rounded-2xl p-5 border-2 border-gray-200">
          <View className="flex-row items-center justify-between mb-4">
            <View className="flex-row items-center gap-2">
              <Text className="font-semibold">Pool Status</Text>
              <View className={`w-2 h-2 rounded-full ${isConnected ? 'bg-green-500' : 'bg-yellow-500'}`} />
              <Text className={`text-xs ${isConnected ? 'text-green-600' : 'text-yellow-600'}`}>
                {isConnected ? 'Live' : 'Connecting...'}
              </Text>
            </View>
            <View className="flex-row items-center gap-2">
              {loadingPool && <ActivityIndicator size="small" color="#2563eb" />}
              <TouchableOpacity onPress={() => { refreshPool(); refreshRoute(); }} className="p-2">
                <RefreshCw size={16} color="#9ca3af" />
              </TouchableOpacity>
            </View>
          </View>

          {poolError ? (
            <View className="flex-row items-center gap-2">
              <AlertCircle size={20} color="#ef4444" />
              <Text className="text-red-500 text-sm">{poolError}</Text>
            </View>
          ) : (
            <View className="gap-3">
              <View className="flex-row justify-between">
                <Text className="text-gray-600">Status</Text>
                <View className="px-2 py-1 rounded bg-green-100">
                  <Text className="text-xs font-medium text-green-700">
                    {poolStatus.replace(/_/g, ' ')}
                  </Text>
                </View>
              </View>
              <View className="flex-row justify-between">
                <Text className="text-gray-600">Passengers</Text>
                <View className="flex-row items-center gap-2">
                  <Users size={16} color="#6b7280" />
                  <Text className="font-medium">{passengers.length}/{pool?.max_passengers || capacityFor(pool?.vehicle_type)}</Text>
                </View>
              </View>
              <View className="flex-row justify-between">
                <Text className="text-gray-600">Driver</Text>
                <Text className="font-medium text-green-600">Assigned (You)</Text>
              </View>
              {lastUpdated && (
                <Text className="text-xs text-gray-400 text-right">
                  Updated {lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </Text>
              )}
            </View>
          )}
        </View>

        {/* Passengers Card — Matches CarPoolApp co-riders style */}
        <View className="mx-6 mt-4 bg-white rounded-2xl p-5 border-2 border-gray-200">
          <Text className="font-semibold mb-4">
            Passengers {passengers.length > 0 ? `(${passengers.length})` : ''}
          </Text>

          {loadingPool && passengers.length === 0 ? (
            <View className="items-center py-4">
              <ActivityIndicator size="small" color="#2563eb" />
              <Text className="text-gray-500 text-sm mt-2">Loading passengers...</Text>
            </View>
          ) : passengers.length > 0 ? (
            <View className="gap-3">
              {passengers.map((passenger) => {
                const isCompleted = !!tripRoute?.stops.find((stop) => stop.userId === passenger.user_id && stop.type === 'DROPOFF')?.done;

                return (
                  <View key={passenger.user_id} className={`${isCompleted ? 'opacity-60' : ''}`}>
                    <View className="flex-row items-center gap-3">
                      <View className="w-10 h-10 rounded-full items-center justify-center bg-blue-100 border-2 border-white">
                        <Text className="text-blue-800 font-semibold">{passenger.name.charAt(0)}</Text>
                      </View>
                      <View className="flex-1">
                        <View className="flex-row items-center gap-2">
                          <Text className="text-gray-800 font-medium">{passenger.name}</Text>
                          {passenger.rating !== undefined && passenger.rating > 0 && (
                            <View className="flex-row items-center gap-1">
                              <Star size={12} color="#EAB308" fill="#EAB308" />
                              <Text className="text-xs text-gray-600">{passenger.rating}</Text>
                            </View>
                          )}
                        </View>
                      </View>
                      <View className="flex-row gap-2">
                        <TouchableOpacity className="w-10 h-10 rounded-full bg-gray-100 items-center justify-center">
                          <Phone size={16} color="#6B7280" />
                        </TouchableOpacity>
                        <TouchableOpacity className="w-10 h-10 rounded-full bg-gray-100 items-center justify-center">
                          <MessageCircle size={16} color="#4b5563" />
                        </TouchableOpacity>
                      </View>
                    </View>

                    {/* Pickup / Dropoff addresses */}
                    <View className="bg-gray-50 rounded-lg p-3 mt-2 mb-2 ml-12">
                      <View className="flex-row items-start gap-2 mb-2">
                        <Text className="text-green-700 font-medium">↑ Pickup:</Text>
                        <Text className="text-gray-700 flex-1" numberOfLines={1}>{passenger.pickup?.address || 'N/A'}</Text>
                      </View>
                      <View className="flex-row items-start gap-2">
                        <Text className="text-red-700 font-medium">↓ Drop:</Text>
                        <Text className="text-gray-700 flex-1" numberOfLines={1}>{passenger.dropoff?.address || 'N/A'}</Text>
                      </View>
                    </View>

                  </View>
                );
              })}
            </View>
          ) : (
            <View className="items-center py-4">
              <Users size={32} color="#d1d5db" />
              <Text className="text-gray-500 text-center mt-2">No passengers yet</Text>
              <Text className="text-gray-400 text-xs text-center mt-1">
                Waiting for passengers to join...
              </Text>
            </View>
          )}
        </View>

        {/* The stops could not load; the hook keeps trying by itself too. */}
        {!tripRoute && routeError && (
          <View className="mx-6 mt-4 bg-white rounded-2xl p-5 border-2 border-red-200 flex-row items-center gap-3">
            <AlertCircle size={20} color="#ef4444" />
            <Text className="flex-1 text-red-600 text-sm">Could not load the stops. {routeError}</Text>
            <TouchableOpacity onPress={refreshRoute} disabled={loadingTripRoute}>
              <Text className="text-blue-600 font-medium">Retry</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Stops, in the stored order */}
        {tripRoute && tripRoute.stops.length > 0 && (
          <View className="mx-6 mt-4 bg-white rounded-2xl p-5 border-2 border-gray-200">
            <View className="flex-row items-center justify-between mb-4">
              <Text className="font-semibold">Stops</Text>
              <TouchableOpacity onPress={() => openNavigation('wholeTrip')} disabled={loadingNavLink || allStopsDone}>
                <Text className="text-blue-600 font-medium">Whole trip</Text>
              </TouchableOpacity>
            </View>
            <View className="gap-3">
              {tripRoute.stops.map((stop) => {
                const isNext = nextStop?.order === stop.order;
                const passengerName = passengers.find((p) => p.user_id === stop.userId)?.name || 'rider';
                return (
                  <View key={`${stop.rideId}-${stop.type}`} className="gap-2">
                    <View className="flex-row items-center gap-3">
                      <View
                        className={`w-6 h-6 rounded-full items-center justify-center ${stop.type === 'PICKUP' ? 'bg-green-500' : 'bg-red-500'} ${stop.done ? 'opacity-50' : ''}`}
                      >
                        <Text className="text-white text-xs font-bold">{stop.order}</Text>
                      </View>
                      <View className="flex-1">
                        <Text className={`font-medium ${stop.done ? 'text-gray-400' : ''}`} numberOfLines={1}>
                          {stop.type === 'PICKUP' ? 'Pick up' : 'Drop off'} {passengerName} · {stop.name}
                        </Text>
                      </View>
                      {stop.done && <CheckCircle size={16} color="#16a34a" />}
                    </View>
                    {isNext && (
                      <TouchableOpacity
                        className="ml-9 h-10 rounded-lg bg-green-600 flex-row items-center justify-center"
                        onPress={() => handleStopDone(stop)}
                        disabled={markingStop}
                      >
                        <Text className="text-white font-medium">
                          {stop.type === 'PICKUP' ? `Picked up ${passengerName}` : `Dropped off ${passengerName}`}
                        </Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              })}
            </View>
          </View>
        )}

        {/* Trip Details */}
        <View className="mx-6 mt-4 bg-white rounded-2xl p-5 border-2 border-gray-200">
          <Text className="font-semibold mb-4">Trip Details</Text>

          <View className="gap-3">
            <View className="flex-row justify-between">
              <Text className="text-gray-600">Vehicle Type</Text>
              <Text className="font-medium">{pool?.vehicle_type || 'N/A'}</Text>
            </View>
            <View className="flex-row justify-between">
              <Text className="text-gray-600">Estimated Time</Text>
              <Text className="font-medium">
                {routeDurationMinutes
                  ? `${routeDurationMinutes} mins`
                  : pool?.estimated_arrival_minutes
                    ? `${pool.estimated_arrival_minutes} mins`
                    : 'Calculating...'}
              </Text>
            </View>
            <View className="flex-row justify-between">
              <Text className="text-gray-600">Total Earnings</Text>
              <Text className="font-semibold text-blue-600">৳{pool?.total_earnings || 0}</Text>
            </View>
            <View className="flex-row justify-between">
              <Text className="text-gray-600">Fare per Person</Text>
              <Text className="font-medium">৳{pool?.fare_per_person || 0}</Text>
            </View>
            <View className="flex-row justify-between">
              <Text className="text-gray-600">Passengers Completed</Text>
              <Text className="font-medium">{tripRoute ? tripRoute.stops.filter((stop) => stop.type === 'DROPOFF' && stop.done).length : 0}/{passengers.length}</Text>
            </View>
          </View>
        </View>

        {/* Action Buttons */}
        {!['COMPLETED', 'CANCELLED'].includes(poolStatus) && (
          <View className="mx-6 mt-4 flex-row gap-3">
            <TouchableOpacity
              onPress={handleCancelRide}
              className="flex-1 h-14 rounded-xl border-2 border-gray-300 bg-white flex-row items-center justify-center"
            >
              <X size={20} color="#6b7280" />
              <Text className="text-gray-600 font-semibold ml-2">Cancel Ride</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleCompletePool}
              disabled={!allCompleted}
              className={`flex-1 h-14 rounded-xl flex-row items-center justify-center ${allCompleted ? 'bg-green-600' : 'bg-gray-300'}`}
            >
              <CheckCircle size={20} color="white" />
              <Text className="text-white font-semibold ml-2">Complete Pool</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Billing Dialog */}
        {billingPassenger && (
          <PassengerBillingDialog
            isOpen={billingPassenger !== null}
            passenger={billingPassenger}
            earnings={billingEarnings}
            distance={billingDistance}
            onClose={() => setBillingPassenger(null)}
          />
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
