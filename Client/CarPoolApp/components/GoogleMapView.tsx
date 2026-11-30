import React, { useState, useEffect, useRef } from 'react';
import { View, StyleSheet, Text } from 'react-native';
import * as Location from 'expo-location';
import Constants from 'expo-constants';
import StaticMapView from './StaticMapView';
import DriverMarker from './DriverMarker';
import StopMarker from './StopMarker';

const isExpoGo = Constants.appOwnership === 'expo';

let NativeMapView: any = null;
let NativeMarker: any = null;
let PROVIDER_GOOGLE: any = null;

if (!isExpoGo) {
  try {
    const RNMaps = require('react-native-maps');
    NativeMapView = RNMaps.default;
    NativeMarker = RNMaps.Marker;
    PROVIDER_GOOGLE = RNMaps.PROVIDER_GOOGLE;
  } catch (e) {
    console.log('react-native-maps not available');
  }
}

type LatLng = { latitude: number; longitude: number };

interface MarkerData {
  id: string;
  latitude: number;
  longitude: number;
  title?: string;
  icon?: 'pickup' | 'dropoff' | 'driver' | 'current' | 'default' | 'pool';
  /** A trip stop's number: drawn as a numbered badge instead of a plain pin */
  label?: string;
  done?: boolean;
}

interface GoogleMapViewProps {
  center?: LatLng;
  zoom?: number;
  markers?: MarkerData[];
  pickupLocation?: LatLng;
  dropoffLocation?: LatLng;
  style?: any;
  children?: React.ReactNode;
  showUserLocation?: boolean;
  // The assigned driver's live position, drawn as a gliding car. It is not
  // part of the camera framing, so the map stays still while the car moves.
  driverLocation?: LatLng;
}

const NO_MARKERS: MarkerData[] = [];

const markerColors: Record<string, string> = {
  pickup: '#22C55E',
  dropoff: '#EF4444',
  driver: '#3B82F6',
  current: '#3B82F6',
  default: '#F59E0B',
  pool: '#8B5CF6', // Purple for pool location
};

export default function GoogleMapView({
  center,
  zoom = 14,
  markers = NO_MARKERS,
  pickupLocation,
  dropoffLocation,
  style,
  children,
  showUserLocation = true,
  driverLocation,
}: GoogleMapViewProps) {
  const mapRef = useRef<any>(null);
  const [location, setLocation] = useState<LatLng | null>(center || null);
  const [loading, setLoading] = useState(!center);
  const [mapReady, setMapReady] = useState(false);

  // Parents often build a fresh center object on every render, so the effect
  // keys on the numbers rather than the object.
  const centerLat = center?.latitude;
  const centerLng = center?.longitude;

  useEffect(() => {
    if (centerLat !== undefined && centerLng !== undefined) {
      setLocation({ latitude: centerLat, longitude: centerLng });
      setLoading(false);
      return;
    }

    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') {
          setLocation({ latitude: 23.8103, longitude: 90.4125 });
          setLoading(false);
          return;
        }

        const currentLocation = await Location.getCurrentPositionAsync({});
        setLocation({
          latitude: currentLocation.coords.latitude,
          longitude: currentLocation.coords.longitude,
        });
      } catch (error) {
        console.log('Location error:', error);
        setLocation({ latitude: 23.8103, longitude: 90.4125 });
      } finally {
        setLoading(false);
      }
    })();
  }, [centerLat, centerLng]);

  // Everything the camera should frame, as a string: a re-render with equal
  // coordinates gives the same key and does not move the map.
  const fitKey = [
    ...(pickupLocation ? [pickupLocation] : []),
    ...(dropoffLocation ? [dropoffLocation] : []),
    ...markers,
  ]
    .map(point => `${point.latitude},${point.longitude}`)
    .join('|');

  useEffect(() => {
    if (isExpoGo || !NativeMapView) return;
    if (!mapRef.current || !mapReady || !fitKey) return;

    const points = fitKey.split('|').map(pair => {
      const [latitude, longitude] = pair.split(',').map(Number);
      return { latitude, longitude };
    });

    if (points.length > 1) {
      mapRef.current.fitToCoordinates(points, {
        edgePadding: { top: 60, right: 60, bottom: 60, left: 60 },
        animated: true,
      });
    } else {
      mapRef.current.animateToRegion({
        latitude: points[0].latitude,
        longitude: points[0].longitude,
        latitudeDelta: 0.02,
        longitudeDelta: 0.02,
      }, 500);
    }
  }, [mapReady, fitKey]);

  if (isExpoGo || !NativeMapView) {
    return (
      <StaticMapView
        center={location || center || { latitude: 23.8103, longitude: 90.4125 }}
        pickupLocation={pickupLocation}
        dropoffLocation={dropoffLocation}
        style={style}
      >
        {children}
      </StaticMapView>
    );
  }

  if (loading || !location) {
    return (
      <View style={[styles.placeholder, style]}>
        <Text style={styles.loadingText}>Loading map...</Text>
        {children}
      </View>
    );
  }

  const latitudeDelta = 0.01 * (15 - zoom);
  const longitudeDelta = 0.01 * (15 - zoom);

  return (
    <View style={[styles.container, style]}>
      <NativeMapView
        ref={mapRef}
        style={styles.map}
        provider={PROVIDER_GOOGLE}
        onMapReady={() => setMapReady(true)}
        onLayout={() => setMapReady(true)}
        initialRegion={{
          latitude: location.latitude,
          longitude: location.longitude,
          latitudeDelta: Math.max(0.005, latitudeDelta),
          longitudeDelta: Math.max(0.005, longitudeDelta),
        }}
        showsUserLocation={showUserLocation}
        showsMyLocationButton
        showsCompass
        zoomEnabled={true}
        scrollEnabled={true}
        rotateEnabled={true}
        pitchEnabled={true}
        zoomControlEnabled={true}
      >
        {pickupLocation && (
          <NativeMarker
            coordinate={pickupLocation}
            title="Pickup"
            pinColor={markerColors.pickup}
          />
        )}

        {dropoffLocation && (
          <NativeMarker
            coordinate={dropoffLocation}
            title="Destination"
            pinColor={markerColors.dropoff}
          />
        )}

        {markers.map((marker) =>
          marker.label ? (
            <StopMarker
              key={marker.id}
              coordinate={{ latitude: marker.latitude, longitude: marker.longitude }}
              label={marker.label}
              title={marker.title}
              kind={marker.icon === 'dropoff' ? 'dropoff' : 'pickup'}
              done={marker.done}
            />
          ) : (
            <NativeMarker
              key={marker.id}
              coordinate={{ latitude: marker.latitude, longitude: marker.longitude }}
              title={marker.title}
              pinColor={markerColors[marker.icon || 'default']}
            />
          )
        )}

        {driverLocation && <DriverMarker coordinate={driverLocation} />}
      </NativeMapView>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    position: 'relative',
  },
  map: {
    ...StyleSheet.absoluteFillObject,
  },
  placeholder: {
    flex: 1,
    backgroundColor: '#e5e7eb',
    justifyContent: 'center',
    alignItems: 'center',
    position: 'relative',
  },
  loadingText: {
    color: '#6b7280',
    fontSize: 14,
  },
});
