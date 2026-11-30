import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator, Alert } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { MapPin, Users, ChevronRight, ChevronLeft, Car, AlertCircle, Plus, RefreshCw, UserPlus, Taka, Clock } from './Icons';
import { Button } from './ui/button';
import type { Destination, UserProfile, Pool, Location } from '../contexts/GlobalContext';
import { usePools } from '../hooks/usePools';
import { useRides } from '../hooks/useRides';
import { rideService, RideEstimate } from '../services/ride.service';
import { poolService, PoolPreviewResponse, PoolPreviewParams } from '../services/pool.service';
import type { PreviewStop } from '../types';
import { priyoSathiService } from '../services/priyoSathi.service';
import { ApiError } from '../utils/apiClient';
import { recoverFromFailedJoin } from '../utils/joinFailure';
import GoogleMapView from './GoogleMapView';
import AvailablePoolCard, { PoolSearchResultData, CoRiderInfo } from './AvailablePoolCard';
import PriyoSathiInviteModal from './PriyoSathiInviteModal';
import ScheduleRidePicker from './ScheduleRidePicker';
import { useAdvanceBookings } from '../hooks/useAdvanceBookings';

type RideConfirmationProps = {
  pickupLocation?: Location | null;
  destination: Destination | null;
  userProfile: UserProfile | null;
  rideType: 'female-only' | 'regular' | null;
  onPoolSelect: (pool: Pool) => void;
  onBack: () => void;
};

type MapMarker = {
  id: string;
  latitude: number;
  longitude: number;
  title: string;
  icon: 'pickup' | 'dropoff' | 'pool';
  /** A number drawn on the pin: the stop's place in the trip */
  label?: string;
};

const NO_MARKERS: MapMarker[] = [];

export default function RideConfirmation({ pickupLocation, destination, userProfile, rideType, onPoolSelect, onBack }: RideConfirmationProps) {
  const insets = useSafeAreaInsets();
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(null);
  const [activeRideType, setActiveRideType] = useState<'female-only' | 'regular'>(rideType || 'regular');
  const [selectedVehicleType, setSelectedVehicleType] = useState<'CAR' | 'CNG' | null>(null);
  // Booking mode: ride now and pick a pool, or schedule and be auto-assigned.
  const [bookingMode, setBookingMode] = useState<'INSTANT' | 'ADVANCE'>('INSTANT');
  const [scheduledPickupAt, setScheduledPickupAt] = useState<Date | null>(null);
  const [showConfirmButton, setShowConfirmButton] = useState(false);
  const [isCreatingPool, setIsCreatingPool] = useState(false);
  const [isJoiningPool, setIsJoiningPool] = useState(false);
  const [rideEstimate, setRideEstimate] = useState<RideEstimate | null>(null);
  const [estimateLoading, setEstimateLoading] = useState(false);
  const isFemale = userProfile?.gender === 'female';

  // Priyo Sathi state
  const [showPriyoSathiModal, setShowPriyoSathiModal] = useState(false);
  const [priyoSathiCount, setPriyoSathiCount] = useState(0);
  const [invitedFriends, setInvitedFriends] = useState<{ id: string; name: string }[]>([]);
  const [poolPreviewCache, setPoolPreviewCache] = useState<Record<string, PoolPreviewResponse>>({});
  const [poolPreviewErrors, setPoolPreviewErrors] = useState<Record<string, string>>({});
  const [poolPreviewLoadingId, setPoolPreviewLoadingId] = useState<string | null>(null);
  const [poolDetailsLoadingId, setPoolDetailsLoadingId] = useState<string | null>(null);
  const [poolDetailsAttempted, setPoolDetailsAttempted] = useState<Record<string, boolean>>({});
  const [poolDetailsCache, setPoolDetailsCache] = useState<Record<string, any>>({});
  const [poolPreviewMarkers, setPoolPreviewMarkers] = useState<Record<string, MapMarker[]>>({});

  // Effects and map pins key on the numbers: callers may hand in fresh objects
  // for the same trip.
  const pickupLat = pickupLocation?.latitude;
  const pickupLng = pickupLocation?.longitude;
  const destinationLat = destination?.latitude;
  const destinationLng = destination?.longitude;

  // Reset preview cache when core trip inputs change
  useEffect(() => {
    setPoolPreviewCache({});
    setPoolPreviewErrors({});
    setPoolPreviewLoadingId(null);
    setPoolPreviewMarkers({});
    setPoolDetailsLoadingId(null);
    setPoolDetailsAttempted({});
    setPoolDetailsCache({});
  }, [pickupLocation?.latitude, pickupLocation?.longitude, destination?.latitude, destination?.longitude, selectedVehicleType]);

  // Use the pools hook to search for real pools and create new ones
  const { searchPools, createPool, joinPool, searchResults, loading, error } = usePools();

  // Use the rides hook to create rides
  const { requestRide } = useRides();

  // Scheduled bookings. fetchBookings also reports the server's time windows,
  // which the picker needs before the first booking is made.
  const {
    createBooking,
    fetchBookings,
    timing: advanceTiming,
    loading: advanceLoading,
    error: advanceError,
  } = useAdvanceBookings();

  useEffect(() => {
    if (bookingMode === 'ADVANCE' && !advanceTiming) {
      fetchBookings();
    }
  }, [bookingMode, advanceTiming, fetchBookings]);

  // Get available pools from search results
  const availablePools = searchResults?.pools || [];

  // Fetch Priyo Sathi count on mount
  useEffect(() => {
    const fetchPriyoSathiCount = async () => {
      try {
        const res = await priyoSathiService.getCompanions();
        if (res.success && res.data?.companions) {
          const acceptedCount = res.data.companions.filter(c => c.status === 'ACCEPTED').length;
          setPriyoSathiCount(acceptedCount);
        }
      } catch (err) {
        // Silently fail - Priyo Sathi is optional
        console.log('[RideConfirmation] Could not fetch Priyo Sathi count:', err);
        setPriyoSathiCount(0);
      }
    };
    fetchPriyoSathiCount();
  }, []);

  // Fetch ride estimate when locations and vehicle type are set
  useEffect(() => {
    if (pickupLat === undefined || pickupLng === undefined || !destinationLat || !destinationLng || !selectedVehicleType) {
      setRideEstimate(null);
      return;
    }

    let isActive = true;

    const fetchEstimate = async () => {
      setEstimateLoading(true);
      try {
        const response = await rideService.getRideEstimate({
          pickup_lat: pickupLat,
          pickup_lng: pickupLng,
          dropoff_lat: destinationLat,
          dropoff_lng: destinationLng,
          vehicle_type: selectedVehicleType,
        });

        if (isActive && response.success && response.data) {
          setRideEstimate(response.data.estimate);
        }
      } catch (err) {
        if (isActive) {
          console.error('Failed to fetch ride estimate:', err);
          setRideEstimate(null);
        }
      } finally {
        if (isActive) {
          setEstimateLoading(false);
        }
      }
    };

    fetchEstimate();

    return () => {
      isActive = false;
    };
  }, [pickupLat, pickupLng, destinationLat, destinationLng, selectedVehicleType]);
  // Register ride intent on the server as soon as locations are available.
  // This ensures companions can discover this user immediately, not just when the modal opens.
  useEffect(() => {
    if (!pickupLocation?.latitude || !pickupLocation?.longitude ||
        !destination?.latitude || !destination?.longitude) {
      return;
    }

    // Register intent immediately
    priyoSathiService.getNearbyCompanions(
      pickupLocation.latitude,
      pickupLocation.longitude,
      destination.latitude,
      destination.longitude
    ).catch(() => {});

    // Re-register every 30s to keep intent alive (TTL is 5 min)
    const pLat = pickupLocation.latitude!;
    const pLng = pickupLocation.longitude!;
    const dLat = destination.latitude;
    const dLng = destination.longitude;
    const interval = setInterval(() => {
      priyoSathiService.getNearbyCompanions(pLat, pLng, dLat, dLng).catch(() => {});
    }, 30000);

    return () => clearInterval(interval);
  }, [pickupLocation?.latitude, pickupLocation?.longitude, destination?.latitude, destination?.longitude]);

  // Reset queued invites when locations change (new ride context)
  useEffect(() => {
    setInvitedFriends([]);
  }, [pickupLocation?.latitude, pickupLocation?.longitude, destination?.latitude, destination?.longitude]);

  // Handle Priyo Sathi invite
  const handlePriyoSathiInvite = useCallback((companionId: string, companionName: string) => {
    setInvitedFriends(prev => {
      if (prev.find(f => f.id === companionId)) return prev;
      return [...prev, { id: companionId, name: companionName }];
    });
    Alert.alert(
      'Invitation Queued',
      `${companionName} will be notified when you create or join a pool.`,
      [{ text: 'OK' }]
    );
  }, []);

  const selectedPoolPreview = selectedPoolId ? poolPreviewCache[selectedPoolId] : null;
  const selectedPoolPreviewError = selectedPoolId ? (poolPreviewErrors[selectedPoolId] || null) : null;
  const selectedPoolPreviewLoading = selectedPoolId ? poolPreviewLoadingId === selectedPoolId : false;
  const selectedPoolMarkers = selectedPoolId ? (poolPreviewMarkers[selectedPoolId] || NO_MARKERS) : NO_MARKERS;
  const selectedPoolDetails = selectedPoolId ? poolDetailsCache[selectedPoolId] : null;

  const buildCoRidersFromPoolDetails = useCallback((poolDetails: any): CoRiderInfo[] => {
    const members = (poolDetails?.pool_members || []) as Array<{
      user_id: string;
      user?: { full_name?: string };
      ride?: {
        pickup_lat?: number;
        pickup_lng?: number;
        pickup_address?: string;
        dropoff_lat?: number;
        dropoff_lng?: number;
        dropoff_address?: string;
      };
    }>;

    return members
      .filter((member) => !userProfile?.id || member.user_id !== userProfile.id)
      .map((member) => {
        return {
          id: member.user_id,
          name: member.user?.full_name,
          pickupAddress: member.ride?.pickup_address,
          pickupName: member.ride?.pickup_address,
          pickupLat: member.ride?.pickup_lat,
          pickupLng: member.ride?.pickup_lng,
          dropoffAddress: member.ride?.dropoff_address,
          dropoffName: member.ride?.dropoff_address,
          dropoffLat: member.ride?.dropoff_lat,
          dropoffLng: member.ride?.dropoff_lng,
        };
      });
  }, [userProfile?.id]);

  const selectedPoolCoRiders = useMemo<CoRiderInfo[]>(() => {
    if (selectedPoolPreview?.stops && selectedPoolPreview.stops.length > 0) {
      const nameByUserId = new Map<string, string>();
      if (selectedPoolDetails?.pool_members) {
        (selectedPoolDetails.pool_members as Array<{ user_id: string; user?: { full_name?: string } }>).forEach((member) => {
          if (member.user?.full_name) {
            nameByUserId.set(member.user_id, member.user.full_name);
          }
        });
      }

      const ridersById = new Map<string, { info: CoRiderInfo; firstOrder: number }>();
      const orderedStops = [...selectedPoolPreview.stops].sort((a, b) => a.order - b.order);

      for (const stop of orderedStops) {
        if (stop.isCurrentUser) continue;
        const existing = ridersById.get(stop.userId) || {
          info: { id: stop.userId, name: nameByUserId.get(stop.userId) },
          firstOrder: stop.order,
        };
        existing.firstOrder = Math.min(existing.firstOrder, stop.order);

        if (stop.type === 'PICKUP') {
          if (stop.address) {
            existing.info.pickupAddress = stop.address;
            existing.info.pickupName = stop.address;
          }
          existing.info.pickupLat = stop.location.latitude;
          existing.info.pickupLng = stop.location.longitude;
        } else if (stop.type === 'DROPOFF') {
          if (stop.address) {
            existing.info.dropoffAddress = stop.address;
            existing.info.dropoffName = stop.address;
          }
          existing.info.dropoffLat = stop.location.latitude;
          existing.info.dropoffLng = stop.location.longitude;
        }
        ridersById.set(stop.userId, existing);
      }

      return Array.from(ridersById.values())
        .sort((a, b) => a.firstOrder - b.firstOrder)
        .map((entry) => entry.info);
    }

    if (selectedPoolDetails) {
      return buildCoRidersFromPoolDetails(selectedPoolDetails);
    }

    return [];
  }, [selectedPoolDetails, selectedPoolPreview?.stops, buildCoRidersFromPoolDetails]);

  const buildPreviewParams = useCallback((): PoolPreviewParams | null => {
    if (!pickupLocation?.latitude || !pickupLocation?.longitude || !destination?.latitude || !destination?.longitude) {
      return null;
    }

    const params: PoolPreviewParams = {
      pickup_lat: pickupLocation.latitude,
      pickup_lng: pickupLocation.longitude,
      dropoff_lat: destination.latitude,
      dropoff_lng: destination.longitude,
    };

    if (pickupLocation.address) params.pickup_address = pickupLocation.address;
    if (pickupLocation.name) params.pickup_name = pickupLocation.name;
    if (destination.address) params.dropoff_address = destination.address;
    if (destination.name) params.dropoff_name = destination.name;

    return params;
  }, [pickupLocation, destination]);

  // The other riders' stops, numbered by the planned order (yours use your own pins).
  const buildMarkersFromStops = useCallback((poolId: string, stops: PreviewStop[]) => {
    const markers = stops
      .filter((stop) => !stop.isCurrentUser)
      .map((stop) => ({
        id: `pool-stop-${poolId}-${stop.order}`,
        latitude: stop.location.latitude,
        longitude: stop.location.longitude,
        title: stop.type === 'PICKUP' ? 'Co-rider pickup' : 'Co-rider drop-off',
        icon: (stop.type === 'PICKUP' ? 'pickup' : 'dropoff') as 'pickup' | 'dropoff',
        label: String(stop.order),
      }));

    setPoolPreviewMarkers(prev => ({ ...prev, [poolId]: markers }));
  }, []);

  const buildMarkersFromPoolDetails = useCallback((poolId: string, pool: any) => {
    const markers: Array<{
      id: string;
      latitude: number;
      longitude: number;
      title: string;
      icon: 'pickup' | 'dropoff';
    }> = [];

    const members = (pool?.pool_members || []) as Array<{
      user_id: string;
      ride?: {
        pickup_lat?: number;
        pickup_lng?: number;
        dropoff_lat?: number;
        dropoff_lng?: number;
        pickup_address?: string;
        dropoff_address?: string;
      };
    }>;

    members.forEach((member, index) => {
      if (!member.ride) return;
      if (userProfile?.id && member.user_id === userProfile.id) return;

      if (member.ride.pickup_lat !== undefined && member.ride.pickup_lng !== undefined) {
        markers.push({
          id: `pool-member-${poolId}-${member.user_id}-pickup-${index}`,
          latitude: member.ride.pickup_lat,
          longitude: member.ride.pickup_lng,
          title: member.ride.pickup_address || 'Co-rider pickup',
          icon: 'pickup',
        });
      }

      if (member.ride.dropoff_lat !== undefined && member.ride.dropoff_lng !== undefined) {
        markers.push({
          id: `pool-member-${poolId}-${member.user_id}-dropoff-${index}`,
          latitude: member.ride.dropoff_lat,
          longitude: member.ride.dropoff_lng,
          title: member.ride.dropoff_address || 'Co-rider drop-off',
          icon: 'dropoff',
        });
      }
    });

    if (markers.length > 0) {
      setPoolPreviewMarkers(prev => ({ ...prev, [poolId]: markers }));
    }
  }, [userProfile?.id]);

  const fetchPoolPreview = useCallback(async (poolId: string, options?: { force?: boolean }) => {
    const params = buildPreviewParams();
    if (!params) return;

    if (!options?.force && (poolPreviewCache[poolId] || poolPreviewLoadingId === poolId)) {
      return;
    }

    setPoolPreviewLoadingId(poolId);
    setPoolPreviewErrors(prev => {
      if (!prev[poolId]) return prev;
      const next = { ...prev };
      delete next[poolId];
      return next;
    });

    try {
      const response = await poolService.getPoolPreview(poolId, params);
      if (!response.success || !response.data) {
        setPoolPreviewErrors(prev => ({
          ...prev,
          [poolId]: response.message || 'Failed to load pool preview',
        }));
        return;
      }

      const preview = response.data;
      setPoolPreviewCache(prev => ({ ...prev, [poolId]: preview }));
      if (preview.stops.length > 0) {
        buildMarkersFromStops(poolId, preview.stops);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load pool preview';
      setPoolPreviewErrors(prev => ({ ...prev, [poolId]: message }));
    } finally {
      setPoolPreviewLoadingId(current => (current === poolId ? null : current));
    }
  }, [buildPreviewParams, poolPreviewCache, poolPreviewLoadingId, buildMarkersFromStops]);

  // Fetch pool preview (user-specific fare/time + member stops) when a pool is selected
  useEffect(() => {
    if (!selectedPoolId) return;
    if (selectedPoolPreview && selectedPoolMarkers.length > 0) return;

    fetchPoolPreview(selectedPoolId);
  }, [selectedPoolId, selectedPoolPreview, selectedPoolMarkers.length, fetchPoolPreview]);

  // Filter pools based on gender preference
  const filteredPools = availablePools.filter((poolResult: any) => {
    // For now, show all pools from search results
    // The server already handles gender filtering
    return true;
  });

  // Fetch pool details for all pools to show member pickups/dropoffs before tap
  useEffect(() => {
    if (!filteredPools.length) return;

    filteredPools.forEach((poolResult: any) => {
      const poolId = poolResult.poolId;
      if (poolDetailsAttempted[poolId]) return;
      if (poolDetailsCache[poolId]) return;

      setPoolDetailsAttempted(prev => ({ ...prev, [poolId]: true }));
      setPoolDetailsLoadingId(poolId);
      poolService.getPoolById(poolId)
        .then((response) => {
          const pool = response.success ? response.data?.pool : undefined;
          if (pool) {
            setPoolDetailsCache(prev => ({ ...prev, [poolId]: pool }));
            if (selectedPoolId === poolId) {
              buildMarkersFromPoolDetails(poolId, pool);
            }
          }
        })
        .catch(() => {
          // Ignore errors for preview list
        })
        .finally(() => {
          setPoolDetailsLoadingId(current => (current === poolId ? null : current));
        });
    });
  }, [
    filteredPools,
    poolDetailsAttempted,
    poolDetailsCache,
    selectedPoolId,
    buildMarkersFromPoolDetails,
  ]);

  // Search for pools when location/preferences change.
  // Skipped while scheduling: advance riders are auto-assigned, never shown a list.
  useEffect(() => {
    if (bookingMode === 'ADVANCE') {
      return;
    }
    if (!pickupLocation || !destination?.latitude || !destination?.longitude || !selectedVehicleType) {
      return;
    }

    searchPools({
      pickup_lat: pickupLocation.latitude,
      pickup_lng: pickupLocation.longitude,
      dropoff_lat: destination.latitude,
      dropoff_lng: destination.longitude,
      vehicle_type: selectedVehicleType,
      gender_restriction: (isFemale && activeRideType === 'female-only') ? 'FEMALE_ONLY' : 'ANY',
    });
  }, [pickupLocation, destination, selectedVehicleType, isFemale, activeRideType, bookingMode]);

  // Handle reload pools - manually refresh pool search results
  const handleReloadPools = useCallback(() => {
    if (!pickupLocation || !destination?.latitude || !destination?.longitude || !selectedVehicleType) {
      return;
    }

    searchPools({
      pickup_lat: pickupLocation.latitude,
      pickup_lng: pickupLocation.longitude,
      dropoff_lat: destination.latitude,
      dropoff_lng: destination.longitude,
      vehicle_type: selectedVehicleType,
      gender_restriction: (isFemale && activeRideType === 'female-only') ? 'FEMALE_ONLY' : 'ANY',
    });
  }, [pickupLocation, destination, selectedVehicleType, isFemale, activeRideType, searchPools]);

  // After a refused join the pool's preview is out of date: let go of it, then search again.
  const forgetPoolAndSearch = useCallback((poolId: string) => {
    const without = <T,>(cache: Record<string, T>): Record<string, T> => {
      const next = { ...cache };
      delete next[poolId];
      return next;
    };
    setSelectedPoolId(null);
    setPoolPreviewCache(without);
    setPoolPreviewMarkers(without);
    setPoolDetailsCache(without);
    setPoolDetailsAttempted(without);
    handleReloadPools();
  }, [handleReloadPools]);

  // Handle creating a new pool when no matches found
  const handleCreatePool = useCallback(async () => {
    if (!pickupLocation?.latitude || !pickupLocation?.longitude || !destination?.latitude || !destination?.longitude || !selectedVehicleType) {
      return;
    }

    setIsCreatingPool(true);
    try {
      const result = await createPool({
        pickup_lat: pickupLocation.latitude,
        pickup_lng: pickupLocation.longitude,
        pickup_address: pickupLocation.address,
        pickup_name: pickupLocation.name,
        destination_lat: destination.latitude,
        destination_lng: destination.longitude,
        destination_address: destination.address,
        destination_name: destination.name,
        vehicle_type: selectedVehicleType,
        gender_restriction: (isFemale && activeRideType === 'female-only') ? 'FEMALE_ONLY' : 'ANY',
      });

      if (result.success && result.data?.pool) {
        // Send invites to queued Priyo Sathi friends
        if (invitedFriends.length > 0 && result.data.ride?.id) {
          for (const friend of invitedFriends) {
            try {
              await priyoSathiService.inviteToRide(friend.id, result.data.ride.id);
              console.log(`[RideConfirmation] Invited ${friend.name} to ride`);
            } catch (inviteErr) {
              if (inviteErr instanceof ApiError && inviteErr.data?.error?.code === 'ALREADY_INVITED_BY_COMPANION') {
                Alert.alert('Already Invited', inviteErr.message);
              }
              console.warn(`[RideConfirmation] Failed to invite ${friend.name}:`, inviteErr);
            }
          }
        }
        // Pool created successfully - navigate to searching screen
        onPoolSelect(result.data.pool as Pool);
      }
    } catch (err) {
      console.error('Failed to create pool:', err);
    } finally {
      setIsCreatingPool(false);
    }
  }, [pickupLocation, destination, selectedVehicleType, isFemale, activeRideType, createPool, onPoolSelect, invitedFriends]);

  /**
   * Schedule the ride. The server matches it to a compatible pool or starts a
   * new one, so there is nothing for the rider to choose here.
   */
  const handleScheduleRide = useCallback(async () => {
    if (!pickupLocation?.latitude || !pickupLocation?.longitude ||
      !destination?.latitude || !destination?.longitude || !selectedVehicleType || !scheduledPickupAt) {
      return;
    }

    const result = await createBooking({
      pickup_lat: pickupLocation.latitude,
      pickup_lng: pickupLocation.longitude,
      pickup_address: pickupLocation.address,
      pickup_name: pickupLocation.name,
      destination_lat: destination.latitude,
      destination_lng: destination.longitude,
      destination_address: destination.address,
      destination_name: destination.name,
      vehicle_type: selectedVehicleType,
      gender_restriction: (isFemale && activeRideType === 'female-only') ? 'FEMALE_ONLY' : 'ANY',
      scheduled_pickup_at: scheduledPickupAt.toISOString(),
    });

    if (!result.success || !result.booking) {
      Alert.alert('Could not schedule', result.error || 'Please try a different pickup time.');
      return;
    }

    const pickupLabel = new Date(result.booking.pool_scheduled_pickup_at).toLocaleString();
    Alert.alert(
      'Ride scheduled',
      result.booking.created_pool
        ? `You are booked for ${pickupLabel}. We will pool you with riders heading the same way.`
        : `You joined a pool leaving at ${pickupLabel} with ${result.booking.current_passengers} riders.`,
      [{ text: 'OK', onPress: onBack }]
    );
  }, [pickupLocation, destination, selectedVehicleType, scheduledPickupAt, isFemale, activeRideType, createBooking, onBack]);

  // Delay showing the confirm button to prevent touch event overlap
  useEffect(() => {
    if (selectedPoolId) {
      const timer = setTimeout(() => {
        setShowConfirmButton(true);
      }, 150);
      return () => clearTimeout(timer);
    } else {
      setShowConfirmButton(false);
    }
  }, [selectedPoolId]);


  const handlePoolClick = (poolResult: any) => {
    if (selectedPoolId === poolResult.poolId && poolPreviewErrors[poolResult.poolId]) {
      setPoolPreviewErrors(prev => {
        const next = { ...prev };
        delete next[poolResult.poolId];
        return next;
      });
    }
    setSelectedPoolId(poolResult.poolId);
    fetchPoolPreview(poolResult.poolId, { force: selectedPoolId === poolResult.poolId });
  };

  // Handle joining an existing pool - creates a ride first, then joins the pool
  const handleConfirm = useCallback(async () => {
    if (!selectedPoolId || !pickupLocation?.latitude || !pickupLocation?.longitude ||
      !destination?.latitude || !destination?.longitude || !selectedVehicleType) {
      return;
    }

    const poolResult = filteredPools.find((p: any) => p.poolId === selectedPoolId);
    if (!poolResult) return;

    setIsJoiningPool(true);
    try {
      // Step 1: Create a ride request first
      // Use location name instead of address for better user-friendliness in co-rider views
      const rideResult = await requestRide({
        pickup_lat: pickupLocation.latitude,
        pickup_lng: pickupLocation.longitude,
        pickup_address: pickupLocation.name || pickupLocation.address,
        dropoff_lat: destination.latitude,
        dropoff_lng: destination.longitude,
        dropoff_address: destination.name || destination.address,
        vehicle_type: selectedVehicleType,
        gender_restriction: (isFemale && activeRideType === 'female-only') ? 'FEMALE_ONLY' : 'ANY',
      });

      if (!rideResult.success || !rideResult.data) {
        console.error('Failed to create ride:', rideResult.error);
        throw new Error(rideResult.error || 'Failed to create ride');
      }

      // Step 2: Join the pool with the ride ID
      const joinResult = await joinPool(selectedPoolId, rideResult.data.id);

      if (!joinResult.success) {
        // Cancels a refused ride, tells the rider why, and searches again when
        // the list is out of date. A lost answer is first checked with the pool.
        const rideId = rideResult.data.id;
        const outcome = await recoverFromFailedJoin(joinResult, rideId, {
          cancelRide: (id, reason) => rideService.cancelRide(id, reason),
          notify: (title, message) => Alert.alert(title, message),
          research: () => forgetPoolAndSearch(selectedPoolId),
          joinedAnyway: async () => {
            const response = await poolService.getPoolById(selectedPoolId);
            const members = response.success ? response.data?.pool?.pool_members : undefined;
            return members ? members.some((member: { ride_id?: string }) => member.ride_id === rideId) : null;
          },
        });
        if (outcome !== 'JOINED') return;
      }

      // Step 3: Create the pool object for navigation
      const selectedPool: Pool = {
        id: poolResult.poolId,
        creator_user_id: '',
        driver_id: null,
        vehicle_id: null,
        status: 'WAITING_FOR_RIDERS',
        pickup_lat: pickupLocation?.latitude || 0,
        pickup_lng: pickupLocation?.longitude || 0,
        pickup_address: pickupLocation?.address || pickupLocation?.name || null,
        pickup_h3_index: '',
        destination_lat: destination.latitude,
        destination_lng: destination.longitude,
        destination_address: destination.address || destination.name || null,
        destination_h3_index: '',
        vehicle_type: selectedVehicleType,
        gender_restriction: (isFemale && activeRideType === 'female-only') ? 'FEMALE_ONLY' : 'ANY',
        current_passengers: joinResult.currentPassengers || 2,
        max_passengers: selectedVehicleType === 'CNG' ? 2 : 3,
        viability_score: null,
        base_distance_km: null,
        base_duration_minutes: null,
        extended_search_h3: null,
        extended_pickup_h3: null,
        fare_per_person: (selectedPoolPreview?.userEstimate?.fare ?? joinResult.farePerPerson) || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        started_at: null,
        completed_at: null,
        deleted_at: null,
        // Display properties
        eta: selectedPoolPreview?.userEstimate?.durationMinutes
          ? Math.round(selectedPoolPreview.userEstimate.durationMinutes)
          : (poolResult.yourTripMinutes || 5),
        rating: 4.5,
      };

      // Navigate to the searching/waiting screen
      onPoolSelect(selectedPool);
    } catch (err) {
      console.error('Failed to join pool:', err);
    } finally {
      setIsJoiningPool(false);
    }
  }, [selectedPoolId, pickupLocation, destination, selectedVehicleType, isFemale, activeRideType,
    filteredPools, requestRide, joinPool, onPoolSelect, selectedPoolPreview, forgetPoolAndSearch]);

  // Map pins are memoized so every render hands the map the same objects.
  // Use pickup location from props or default to Dhaka center
  const pickupCoords = useMemo(
    () => (pickupLat !== undefined && pickupLng !== undefined
      ? { latitude: pickupLat, longitude: pickupLng }
      : { latitude: 23.8103, longitude: 90.4125 }),
    [pickupLat, pickupLng]
  );

  // Use destination coordinates if available, otherwise use default
  const dropoffCoords = useMemo(
    () => (destinationLat && destinationLng
      ? { latitude: destinationLat, longitude: destinationLng }
      : { latitude: 23.82, longitude: 90.43 }),
    [destinationLat, destinationLng]
  );

  // The selected pool's other stops, numbered by the planned order.
  const mapMarkers = useMemo<MapMarker[]>(
    () => (selectedPoolId && selectedPoolMarkers.length > 0 ? selectedPoolMarkers : NO_MARKERS),
    [selectedPoolId, selectedPoolMarkers]
  );

  return (
    <SafeAreaView className="flex-1 bg-white" edges={['top']}>
      <View className="h-full w-full flex flex-col bg-white">
        {/* Google Map */}
        <View style={{ height: '33%', position: 'relative' }}>
          <GoogleMapView
            center={pickupCoords}
            zoom={12}
            pickupLocation={pickupCoords}
            dropoffLocation={dropoffCoords}
            markers={mapMarkers}
          />

          {/* Back Button */}
          <TouchableOpacity
            onPress={onBack}
            style={{
              position: 'absolute',
              top: 16,
              left: 16,
              zIndex: 10,
              backgroundColor: 'white',
              borderRadius: 20,
              width: 40,
              height: 40,
              alignItems: 'center',
              justifyContent: 'center',
              shadowColor: '#000',
              shadowOffset: { width: 0, height: 2 },
              shadowOpacity: 0.2,
              shadowRadius: 4,
              elevation: 5,
            }}
          >
            <ChevronLeft className="w-6 h-6 text-gray-700" />
          </TouchableOpacity>

          {/* Legend */}
          {selectedPoolId && (
            <View
              style={{
                position: 'absolute',
                top: 16,
                right: 16,
                backgroundColor: 'white',
                borderRadius: 8,
                padding: 12,
                shadowColor: '#000',
                shadowOffset: { width: 0, height: 2 },
                shadowOpacity: 0.15,
                shadowRadius: 4,
                elevation: 5,
              }}
            >
              <View className="flex flex-row items-center gap-2 mb-1.5">
                <View className="w-3 h-3 bg-blue-600 rounded-full"></View>
                <Text className="text-xs text-gray-700">Your stops</Text>
              </View>
              <View className="flex flex-row items-center gap-2 mb-1.5">
                <View className="w-3 h-3 bg-green-500 rounded-full"></View>
                <Text className="text-xs text-gray-700">Co-rider pickups</Text>
              </View>
              <View className="flex flex-row items-center gap-2">
                <View className="w-3 h-3 bg-red-500 rounded-full"></View>
                <Text className="text-xs text-gray-700">Drop-offs</Text>
              </View>
            </View>
          )}
        </View>

        {/* Bottom Sheet */}
        <ScrollView className="flex-1" contentContainerStyle={{ paddingBottom: 140 }}>
          <View className="px-4 py-5">
            {/* Booking Mode: ride now, or schedule for later */}
            <View className="mb-6">
              <View className="flex flex-row items-center gap-2 mb-3 mx-1">
                <Clock className="w-5 h-5 text-gray-700" />
                <Text className="text-base font-semibold text-gray-900">When do you need it?</Text>
              </View>
              <View className="flex flex-row gap-4">
                <Button
                  onPress={() => {
                    setBookingMode('INSTANT');
                    setScheduledPickupAt(null);
                  }}
                  className={`flex-1 h-12 ${bookingMode === 'INSTANT'
                      ? 'bg-blue-600 hover:bg-blue-700'
                      : 'bg-white border-2 border-gray-300'
                    } active:scale-[0.98]`}
                >
                  <Text className={bookingMode === 'INSTANT' ? 'text-white font-semibold' : 'text-gray-900 font-semibold'}>
                    Ride Now
                  </Text>
                </Button>
                <Button
                  onPress={() => {
                    setBookingMode('ADVANCE');
                    setSelectedPoolId(null);
                  }}
                  className={`flex-1 h-12 ${bookingMode === 'ADVANCE'
                      ? 'bg-blue-600 hover:bg-blue-700'
                      : 'bg-white border-2 border-gray-300'
                    } active:scale-[0.98]`}
                >
                  <Text className={bookingMode === 'ADVANCE' ? 'text-white font-semibold' : 'text-gray-900 font-semibold'}>
                    Schedule
                  </Text>
                </Button>
              </View>
              {bookingMode === 'ADVANCE' && (
                <View className="mt-3 mx-1">
                  <Text className="text-sm text-blue-700 bg-blue-50 border border-blue-200 rounded-lg p-3">
                    We pool scheduled rides automatically, so there is no list to pick from.
                  </Text>
                </View>
              )}
            </View>

            {/* Ride Type Selector for Female Users */}
            {isFemale && (
              <View className="mb-6">
                <View className="flex flex-row items-center gap-2 mb-3">
                  <Users className="w-5 h-5 text-gray-700" />
                  <Text className="text-base font-semibold text-gray-900">Ride Type</Text>
                </View>
                <View className="flex flex-row gap-4">
                  <Button
                    onPress={() => {
                      setActiveRideType('female-only');
                      setSelectedPoolId(null); // Reset selection when switching
                    }}
                    className={`flex-1 h-12 transition-all ${activeRideType === 'female-only'
                        ? 'bg-pink-500 border-2 border-pink-500 hover:bg-pink-600'
                        : 'bg-pink-50 border-2 border-pink-300 hover:bg-pink-100'
                      } active:scale-[0.98]`}
                  >
                    <Text className={activeRideType === 'female-only' ? 'text-white font-semibold' : 'text-gray-900 font-semibold'}>
                      RideShare with Female
                    </Text>
                  </Button>
                  <Button
                    onPress={() => {
                      setActiveRideType('regular');
                      setSelectedPoolId(null); // Reset selection when switching
                    }}
                    className={`flex-1 h-12 transition-all ${activeRideType === 'regular'
                        ? 'bg-blue-600 hover:bg-blue-700'
                        : 'bg-white border-2 border-gray-300'
                      } active:scale-[0.98]`}
                  >
                    <Text className={activeRideType === 'regular' ? 'text-white font-semibold' : 'text-gray-900 font-semibold'}>
                      Regular RideShare
                    </Text>
                  </Button>
                </View>
                {activeRideType === 'female-only' && (
                  <View className="mt-3 mx-1">
                    <Text className="text-sm text-pink-600 bg-pink-50 border border-pink-200 rounded-lg p-3">
                      Showing pools with female drivers and riders only for your preference and comfort.
                    </Text>
                  </View>
                )}
              </View>
            )}

            {/* Route Summary */}
            <View className="mx-1 mb-4">
              <View className="flex flex-row items-center justify-between gap-4 py-3 px-4 bg-gray-50 rounded-xl">
                {/* Pickup */}
                <View className="flex-1 flex flex-row items-center gap-3">
                  <View className="w-3 h-3 bg-blue-600 rounded-full flex-shrink-0"></View>
                  <View className="flex-1">
                    <Text className="text-xs text-gray-500">Pickup</Text>
                    <Text className="text-sm font-medium" numberOfLines={1}>{pickupLocation?.name}</Text>
                  </View>
                </View>

                <View className="w-px h-10 bg-gray-300"></View>

                {/* Drop-off */}
                <View className="flex-1 flex flex-row items-center gap-3">
                  <MapPin className="w-4 h-4 text-red-600 fill-red-600 flex-shrink-0" />
                  <View className="flex-1">
                    <Text className="text-xs text-gray-500">Drop-off</Text>
                    <Text className="text-sm font-medium" numberOfLines={1}>{destination?.name}</Text>
                  </View>
                </View>
              </View>
            </View>

            {/* Priyo Sathi Invite Section */}
            {priyoSathiCount > 0 && (
              <TouchableOpacity
                onPress={() => setShowPriyoSathiModal(true)}
                className={`mx-1 mb-4 p-4 rounded-xl border-2 ${
                  isFemale ? 'bg-pink-50 border-pink-200' : 'bg-blue-50 border-blue-200'
                }`}
                activeOpacity={0.7}
              >
                <View className="flex-row items-center justify-between">
                  <View className="flex-row items-center gap-3">
                    <View className={`w-10 h-10 rounded-full items-center justify-center ${
                      isFemale ? 'bg-pink-200' : 'bg-blue-200'
                    }`}>
                      <UserPlus size={20} color={isFemale ? '#db2777' : '#2563eb'} />
                    </View>
                    <View>
                      <Text className={`font-semibold ${isFemale ? 'text-pink-900' : 'text-blue-900'}`}>
                        Invite Priyo Sathi
                      </Text>
                      <Text className={`text-xs ${isFemale ? 'text-pink-600' : 'text-blue-600'}`}>
                        {invitedFriends.length > 0 
                          ? `${invitedFriends.length} friend${invitedFriends.length > 1 ? 's' : ''} invited`
                          : `${priyoSathiCount} friend${priyoSathiCount > 1 ? 's' : ''} available`
                        }
                      </Text>
                    </View>
                  </View>
                  <ChevronRight size={20} color={isFemale ? '#db2777' : '#2563eb'} />
                </View>
                {invitedFriends.length > 0 && (
                  <View className="flex-row flex-wrap gap-2 mt-3">
                    {invitedFriends.map((friend) => (
                      <View 
                        key={`invited-${friend.id}`}
                        className={`px-3 py-1 rounded-full ${isFemale ? 'bg-pink-200' : 'bg-blue-200'}`}
                      >
                        <Text className={`text-xs font-medium ${isFemale ? 'text-pink-800' : 'text-blue-800'}`}>
                          {friend.name}
                        </Text>
                      </View>
                    ))}
                  </View>
                )}
              </TouchableOpacity>
            )}

            {/* Vehicle Type Selector */}
            <View className="mb-6">
              <View className="flex flex-row items-center gap-2 mb-3 mx-1">
                <Car className="w-5 h-5 text-gray-700" />
                <Text className="text-base font-semibold text-gray-900">Select Vehicle Type</Text>
              </View>
              <View className="flex-row flex-wrap gap-4 px-1">
                {/* Car Option */}
                <TouchableOpacity
                  onPress={() => {
                    setSelectedVehicleType('CAR');
                    setSelectedPoolId(null); // Reset pool selection when switching vehicle type
                  }}
                  className={`flex-1 flex-col items-center gap-3 p-4 rounded-xl border-2 transition-all active:scale-[0.98] ${selectedVehicleType === 'CAR'
                      ? 'border-blue-500'
                      : 'border-gray-200'
                    }`}
                  style={selectedVehicleType === 'CAR' ? {
                    backgroundColor: '#eff6ff',
                    shadowColor: '#000',
                    shadowOffset: { width: 0, height: 2 },
                    shadowOpacity: 0.08,
                    shadowRadius: 4,
                    elevation: 4,
                  } : {}}
                >
                  <View className={`w-14 h-14 rounded-full flex items-center justify-center ${selectedVehicleType === 'CAR' ? 'bg-blue-500' : 'bg-gray-200'
                    }`}>
                    <Car className={`w-7 h-7 ${selectedVehicleType === 'CAR' ? 'text-white' : 'text-gray-600'
                      }`} />
                  </View>
                  <View className="items-center">
                    <Text className="text-sm font-medium text-gray-900">Car</Text>
                    <Text className="text-xs text-gray-500 mt-0.5">Max 3 passengers</Text>
                  </View>
                  {selectedVehicleType === 'CAR' && (
                    <View
                      className="absolute top-3 right-3 w-5 h-5 bg-blue-500 rounded-full flex items-center justify-center"
                    >
                      <View className="w-2 h-2 bg-white rounded-full"></View>
                    </View>
                  )}
                </TouchableOpacity>

                {/* CNG Option */}
                <TouchableOpacity
                  onPress={() => {
                    setSelectedVehicleType('CNG');
                    setSelectedPoolId(null); // Reset pool selection when switching vehicle type
                  }}
                  className={`flex-1 flex-col items-center gap-3 p-4 rounded-xl border-2 transition-all active:scale-[0.98] relative ${selectedVehicleType === 'CNG'
                      ? 'border-green-500'
                      : 'border-gray-200'
                    }`}
                  style={selectedVehicleType === 'CNG' ? {
                    backgroundColor: '#f0fdf4',
                    shadowColor: '#000',
                    shadowOffset: { width: 0, height: 2 },
                    shadowOpacity: 0.08,
                    shadowRadius: 4,
                    elevation: 4,
                  } : {}}
                >
                  <View className={`w-14 h-14 rounded-full flex items-center justify-center ${selectedVehicleType === 'CNG' ? 'bg-green-500' : 'bg-gray-200'
                    }`}>
                    {/* CNG Icon - simplified three-wheeler */}
                    <Car className={`w-7 h-7 ${selectedVehicleType === 'CNG' ? 'text-white' : 'text-gray-600'
                      }`} />
                  </View>
                  <View className="items-center">
                    <Text className="text-sm font-medium text-gray-900">CNG</Text>
                    <Text className="text-xs text-gray-500 mt-0.5">Max 2 passengers</Text>
                  </View>
                  {selectedVehicleType === 'CNG' && (
                    <View
                      className="absolute top-3 right-3 w-5 h-5 bg-green-500 rounded-full flex items-center justify-center"
                    >
                      <View className="w-2 h-2 bg-white rounded-full"></View>
                    </View>
                  )}
                </TouchableOpacity>
              </View>
              {!selectedVehicleType && (
                <Text className="text-sm text-gray-500 text-center">Select a vehicle type to see available pools</Text>
              )}
            </View>

            {/* Fare & Savings (Vehicle Estimate) */}
            {selectedVehicleType && (
              <View className="flex flex-row items-center justify-center gap-4 py-3 px-4 bg-gray-50 rounded-xl mx-1 mb-4">
                {estimateLoading ? (
                  <ActivityIndicator size="small" color="#2563eb" />
                ) : rideEstimate ? (
                  <>
                    {(() => {
                      const soloFare = rideEstimate.fareEstimates?.solo;
                      const fare2 = rideEstimate.fareEstimates?.with2Passengers ?? rideEstimate.estimatedFare;
                      const fare3 = rideEstimate.fareEstimates?.with3Passengers ?? rideEstimate.estimatedFare;
                      const savings2 = soloFare !== undefined ? Math.max(0, soloFare - fare2) : rideEstimate.estimatedSavings;
                      const savings3 = soloFare !== undefined ? Math.max(0, soloFare - fare3) : rideEstimate.estimatedSavings;

                      return (
                        <>
                          <View className="flex flex-col items-center">
                            <View className="flex flex-row items-center gap-2">
                              <Taka className="w-5 h-5 text-green-600" />
                              <Text className="font-semibold">৳{Math.round(fare2)}</Text>
                            </View>
                            <Text className="text-xs text-gray-500">2-person pool</Text>
                            <Text className="text-xs text-green-600">Save ৳{Math.floor(savings2)}</Text>
                          </View>
                          <View className="w-px h-10 bg-gray-300"></View>
                          <View className="flex flex-col items-center">
                            <View className="flex flex-row items-center gap-2">
                              <Taka className="w-5 h-5 text-green-600" />
                              <Text className="font-semibold">৳{Math.round(fare3)}</Text>
                            </View>
                            <Text className="text-xs text-gray-500">3-person pool</Text>
                            <Text className="text-xs text-green-600">Save ৳{Math.floor(savings3)}</Text>
                          </View>
                        </>
                      );
                    })()}
                  </>
                ) : (
                  <>
                    <View className="flex flex-row items-center gap-2">
                      <Taka className="w-5 h-5 text-green-600" />
                      <Text className="font-semibold text-gray-400">--</Text>
                    </View>
                    <View className="w-px h-6 bg-gray-300"></View>
                    <View className="flex flex-row items-center gap-2">
                      <Text className="font-semibold text-gray-400">--</Text>
                    </View>
                  </>
                )}
              </View>
            )}

            {/* Pickup time - scheduled rides only */}
            {bookingMode === 'ADVANCE' && selectedVehicleType && (
              <ScheduleRidePicker
                timing={advanceTiming}
                value={scheduledPickupAt}
                onChange={setScheduledPickupAt}
              />
            )}

            {bookingMode === 'ADVANCE' && advanceError && (
              <View className="mx-1 mb-4 p-3 bg-red-50 border border-red-200 rounded-lg">
                <Text className="text-sm text-red-700">{advanceError}</Text>
              </View>
            )}

            {/* Available Pools Section - instant booking only. Advance riders
                are auto-assigned and never browse pools. */}
            {bookingMode === 'INSTANT' && selectedVehicleType && (
              <View style={{ marginTop: 8 }}>
                {/* Section Header */}
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 16,
                    paddingHorizontal: 4,
                  }}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <View
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 10,
                        backgroundColor: '#eff6ff',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Users size={20} color="#2563eb" />
                    </View>
                    <View>
                      <Text style={{ fontSize: 18, fontWeight: '700', color: '#111827' }}>
                        Available Pools
                      </Text>
                      <Text style={{ fontSize: 12, color: '#6b7280' }}>
                        {loading ? 'Searching...' : `${filteredPools.length} pool${filteredPools.length !== 1 ? 's' : ''} found`}
                      </Text>
                    </View>
                  </View>
                  {!loading && filteredPools.length > 0 && (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <TouchableOpacity
                        onPress={handleReloadPools}
                        style={{
                          width: 36,
                          height: 36,
                          borderRadius: 18,
                          backgroundColor: '#eff6ff',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <RefreshCw size={18} color="#2563eb" />
                      </TouchableOpacity>
                      <View
                        style={{
                          backgroundColor: '#dcfce7',
                          paddingHorizontal: 10,
                          paddingVertical: 4,
                          borderRadius: 12,
                        }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: '600', color: '#16a34a' }}>
                          LIVE
                        </Text>
                      </View>
                    </View>
                  )}
                  {!loading && filteredPools.length === 0 && (
                    <TouchableOpacity
                      onPress={handleReloadPools}
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 18,
                        backgroundColor: '#eff6ff',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <RefreshCw size={18} color="#2563eb" />
                    </TouchableOpacity>
                  )}
                </View>

                {/* Loading State */}
                {loading && (
                  <View
                    style={{
                      alignItems: 'center',
                      paddingVertical: 40,
                      paddingHorizontal: 20,
                      backgroundColor: '#f9fafb',
                      borderRadius: 16,
                      borderWidth: 1,
                      borderColor: '#e5e7eb',
                      borderStyle: 'dashed',
                    }}
                  >
                    <View
                      style={{
                        width: 64,
                        height: 64,
                        borderRadius: 32,
                        backgroundColor: '#eff6ff',
                        alignItems: 'center',
                        justifyContent: 'center',
                        marginBottom: 16,
                      }}
                    >
                      <ActivityIndicator size="large" color="#2563eb" />
                    </View>
                    <Text style={{ fontSize: 16, fontWeight: '600', color: '#374151', marginBottom: 4 }}>
                      Finding nearby pools...
                    </Text>
                    <Text style={{ fontSize: 13, color: '#6b7280', textAlign: 'center' }}>
                      We&apos;re matching you with riders heading your way
                    </Text>
                  </View>
                )}

                {/* Error State */}
                {error && !loading && (
                  <View
                    style={{
                      alignItems: 'center',
                      paddingVertical: 32,
                      paddingHorizontal: 20,
                      backgroundColor: '#fef2f2',
                      borderRadius: 16,
                      borderWidth: 1,
                      borderColor: '#fecaca',
                    }}
                  >
                    <View
                      style={{
                        width: 56,
                        height: 56,
                        borderRadius: 28,
                        backgroundColor: '#fee2e2',
                        alignItems: 'center',
                        justifyContent: 'center',
                        marginBottom: 12,
                      }}
                    >
                      <AlertCircle size={28} color="#dc2626" />
                    </View>
                    <Text style={{ fontSize: 16, fontWeight: '600', color: '#b91c1c', marginBottom: 4 }}>
                      Search Failed
                    </Text>
                    <Text style={{ fontSize: 13, color: '#dc2626', textAlign: 'center' }}>
                      {error}
                    </Text>
                  </View>
                )}

                {/* Road routing was down: the list may be missing pools */}
                {!loading && !error && searchResults?.routing_unavailable && (
                  <View style={{ marginBottom: 12, padding: 12, borderRadius: 12, backgroundColor: '#fffbeb', borderWidth: 1, borderColor: '#fde68a' }}>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: '#92400e' }}>We couldn&apos;t check the roads just now</Text>
                    <Text style={{ fontSize: 13, color: '#b45309', marginTop: 2 }}>Some pools may be missing. Try again in a moment.</Text>
                    <TouchableOpacity onPress={handleReloadPools} style={{ marginTop: 8 }}>
                      <Text style={{ fontSize: 13, fontWeight: '600', color: '#2563eb' }}>Try again</Text>
                    </TouchableOpacity>
                  </View>
                )}

                {/* No Pools Found - Create Pool CTA */}
                {!loading && !error && filteredPools.length === 0 && (
                  <View
                    style={{
                      alignItems: 'center',
                      paddingVertical: 32,
                      paddingHorizontal: 20,
                      backgroundColor: '#eff6ff',
                      borderRadius: 16,
                      borderWidth: 1,
                      borderColor: '#bfdbfe',
                    }}
                  >
                    <View
                      style={{
                        width: 72,
                        height: 72,
                        borderRadius: 36,
                        backgroundColor: '#dbeafe',
                        alignItems: 'center',
                        justifyContent: 'center',
                        marginBottom: 16,
                      }}
                    >
                      <Users size={36} color="#2563eb" />
                    </View>
                    <Text style={{ fontSize: 18, fontWeight: '700', color: '#1e40af', marginBottom: 6, textAlign: 'center' }}>
                      No pools found nearby
                    </Text>
                    <Text style={{ fontSize: 14, color: '#3b82f6', textAlign: 'center', marginBottom: 20, lineHeight: 20 }}>
                      Be the first to create a pool for this route and share rides with others.
                    </Text>

                    <TouchableOpacity
                      onPress={handleCreatePool}
                      disabled={isCreatingPool}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: '#2563eb',
                        paddingHorizontal: 24,
                        paddingVertical: 14,
                        borderRadius: 12,
                        gap: 8,
                        shadowColor: '#2563eb',
                        shadowOffset: { width: 0, height: 4 },
                        shadowOpacity: 0.3,
                        shadowRadius: 8,
                        elevation: 6,
                        opacity: isCreatingPool ? 0.7 : 1,
                      }}
                    >
                      {isCreatingPool ? (
                        <ActivityIndicator size="small" color="#ffffff" />
                      ) : (
                        <Plus size={20} color="#ffffff" />
                      )}
                      <Text style={{ fontSize: 16, fontWeight: '600', color: '#ffffff' }}>
                        {isCreatingPool ? 'Creating Pool...' : 'Create New Pool'}
                      </Text>
                    </TouchableOpacity>

                    {/* Alternatives */}
                    {/* {alternatives.length > 0 && (
                      <View style={{ width: '100%', marginTop: 20 }}>
                        <Text style={{ fontSize: 13, color: '#6b7280', marginBottom: 8 }}>
                          Or try these alternatives:
                        </Text>
                        {alternatives.map((alt: any, idx: number) => (
                          <View
                            key={idx}
                            style={{
                              backgroundColor: '#ffffff',
                              borderRadius: 10,
                              padding: 12,
                              marginBottom: 8,
                              borderWidth: 1,
                              borderColor: '#e5e7eb',
                            }}
                          >
                            <Text style={{ fontSize: 14, fontWeight: '600', color: '#374151' }}>
                              {alt.title}
                            </Text>
                            <Text style={{ fontSize: 12, color: '#6b7280', marginTop: 2 }}>
                              {alt.description}
                            </Text>
                          </View>
                        ))}
                      </View>
                    )} */}
                  </View>
                )}

                {/* Pool Results - Using new AvailablePoolCard */}
                {!loading && !error && filteredPools.length > 0 && (
                  <View>
                    {/* Results Header */}
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        marginBottom: 12,
                        paddingHorizontal: 4,
                      }}
                    >
                      <Text style={{ fontSize: 13, color: '#6b7280' }}>
                        Tap a pool to see details and join
                      </Text>
                      <Text style={{ fontSize: 12, color: '#9ca3af' }}>
                        Sorted by match
                      </Text>
                    </View>

                    {/* Pool Cards */}
                    {filteredPools.map((poolResult: any) => {
                      const isSelected = selectedPoolId === poolResult.poolId;
                      const poolDetails = poolDetailsCache[poolResult.poolId];
                      // Every other rider, the creator too: the planned order, not the creator, leads.
                      const coRidersForCard = isSelected && selectedPoolCoRiders.length > 0
                        ? selectedPoolCoRiders
                        : (poolDetails ? buildCoRidersFromPoolDetails(poolDetails) : []);
                      // The server summarised the pool; the card shows it as is.
                      const poolData: PoolSearchResultData = poolResult;

                      return (
                        <AvailablePoolCard
                          key={poolResult.poolId}
                          pool={poolData}
                          isSelected={isSelected}
                          onPress={() => handlePoolClick(poolResult)}
                          coRiders={coRidersForCard}
                          userEstimate={isSelected ? selectedPoolPreview?.userEstimate || null : null}
                          previewLoading={isSelected && selectedPoolPreviewLoading}
                          previewError={isSelected ? selectedPoolPreviewError : null}
                        />
                      );
                    })}

                    {/* Create Pool Alternative */}
                    <TouchableOpacity
                      onPress={handleCreatePool}
                      disabled={isCreatingPool}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: '#f9fafb',
                        borderWidth: 2,
                        borderColor: '#e5e7eb',
                        borderStyle: 'dashed',
                        borderRadius: 16,
                        padding: 16,
                        gap: 8,
                        marginTop: 4,
                      }}
                    >
                      <Plus size={20} color="#6b7280" />
                      <Text style={{ fontSize: 14, fontWeight: '500', color: '#6b7280' }}>
                        Or create your own pool
                      </Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            )}

            {/* Payment Method */}
            <View className="mt-6 pt-5 border-t border-gray-200">
              <TouchableOpacity
                className="flex flex-row items-center justify-between py-3 px-4 rounded-xl"
                style={{ backgroundColor: '#f9fafb' }}
              >
                <Text className="text-gray-700 font-medium">Payment Method</Text>
                <View className="flex flex-row items-center gap-2">
                  <Text className="text-gray-900 font-semibold">Cash</Text>
                  <ChevronRight className="w-5 h-5 text-gray-400" />
                </View>
              </TouchableOpacity>
            </View>
          </View>
        </ScrollView>

        {/* Schedule button - shown instead of the join button while scheduling */}
        {bookingMode === 'ADVANCE' && selectedVehicleType && scheduledPickupAt && (
          <View
            className="absolute left-0 right-0 px-4 py-4 bg-white border-t border-gray-200"
            style={{
              bottom: 64 + insets.bottom,
              shadowColor: '#000',
              shadowOffset: { width: 0, height: -2 },
              shadowOpacity: 0.1,
              shadowRadius: 8,
              elevation: 10
            }}
          >
            <Button
              onPress={handleScheduleRide}
              disabled={advanceLoading}
              className={`w-full h-14 ${isFemale ? 'bg-pink-500 hover:bg-pink-600' : 'bg-blue-600 hover:bg-blue-700'} active:scale-[0.98] transition-transform rounded-xl ${advanceLoading ? 'opacity-70' : ''}`}
              textClassName="text-white font-bold text-base"
            >
              {advanceLoading ? (
                <View className="flex-row items-center gap-2">
                  <ActivityIndicator size="small" color="#ffffff" />
                  <Text className="text-white font-bold text-base">Scheduling...</Text>
                </View>
              ) : (
                'Schedule Ride'
              )}
            </Button>
          </View>
        )}

        {/* Fixed Confirm Button above bottom nav - accounts for system navigation bar */}
        {bookingMode === 'INSTANT' && showConfirmButton && selectedPoolId && (
          <View
            className="absolute left-0 right-0 px-4 py-4 bg-white border-t border-gray-200"
            style={{
              bottom: 64 + insets.bottom, // 64 = bottom nav height + system nav bar
              shadowColor: '#000',
              shadowOffset: { width: 0, height: -2 },
              shadowOpacity: 0.1,
              shadowRadius: 8,
              elevation: 10
            }}
          >
            <Button
              onPress={handleConfirm}
              disabled={isJoiningPool}
              className={`w-full h-14 ${isFemale ? 'bg-pink-500 hover:bg-pink-600' : 'bg-blue-600 hover:bg-blue-700'} active:scale-[0.98] transition-transform rounded-xl ${isJoiningPool ? 'opacity-70' : ''}`}
              textClassName="text-white font-bold text-base"
            >
              {isJoiningPool ? (
                <View className="flex-row items-center gap-2">
                  <ActivityIndicator size="small" color="#ffffff" />
                  <Text className="text-white font-bold text-base">Joining Pool...</Text>
                </View>
              ) : (
                'Join RideShare Pool'
              )}
            </Button>
          </View>
        )}

        {/* Priyo Sathi Invite Modal */}
        <PriyoSathiInviteModal
          visible={showPriyoSathiModal}
          onClose={() => setShowPriyoSathiModal(false)}
          onInvite={handlePriyoSathiInvite}
          pickupLat={pickupLocation?.latitude}
          pickupLng={pickupLocation?.longitude}
          destinationLat={destination?.latitude}
          destinationLng={destination?.longitude}
          isFemale={isFemale}
        />
      </View>
    </SafeAreaView>
  );
}
