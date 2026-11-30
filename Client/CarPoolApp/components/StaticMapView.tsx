import React from 'react';
import { View, StyleSheet, Text, Linking, TouchableOpacity } from 'react-native';

type LatLng = { latitude: number; longitude: number };

interface StaticMapViewProps {
  center?: LatLng;
  pickupLocation?: LatLng;
  dropoffLocation?: LatLng;
  style?: any;
  children?: React.ReactNode;
}

const formatCoordinates = (point: LatLng) =>
  `${point.latitude.toFixed(4)}, ${point.longitude.toFixed(4)}`;

// Shown where the native map can't run (Expo Go). It makes no Google calls:
// the app carries no key for them. The link opens Google Maps itself.
export default function StaticMapView({
  center = { latitude: 23.8103, longitude: 90.4125 },
  pickupLocation,
  dropoffLocation,
  style,
  children,
}: StaticMapViewProps) {
  const openInGoogleMaps = (): void => {
    const destination = dropoffLocation || center;
    let url = `https://www.google.com/maps/dir/?api=1&destination=${destination.latitude},${destination.longitude}`;
    if (pickupLocation) {
      url += `&origin=${pickupLocation.latitude},${pickupLocation.longitude}`;
    }
    Linking.openURL(url);
  };

  return (
    <View style={[styles.container, style]}>
      <View style={styles.content}>
        <Text style={styles.title}>Map preview is not available here</Text>

        {pickupLocation && (
          <View style={styles.infoCard}>
            <Text style={styles.infoLabel}>Pickup</Text>
            <Text style={styles.infoCoords}>{formatCoordinates(pickupLocation)}</Text>
          </View>
        )}

        {dropoffLocation && (
          <View style={styles.infoCard}>
            <Text style={styles.infoLabel}>Destination</Text>
            <Text style={styles.infoCoords}>{formatCoordinates(dropoffLocation)}</Text>
          </View>
        )}

        <TouchableOpacity style={styles.openButton} onPress={openInGoogleMaps}>
          <Text style={styles.openButtonText}>Open in Google Maps</Text>
        </TouchableOpacity>
      </View>

      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    position: 'relative',
    backgroundColor: '#f3f4f6',
  },
  content: {
    flex: 1,
    justifyContent: 'center',
    padding: 16,
  },
  title: {
    fontSize: 14,
    fontWeight: '600',
    color: '#374151',
    marginBottom: 12,
    textAlign: 'center',
  },
  infoCard: {
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 12,
    marginBottom: 8,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  infoLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#374151',
    marginBottom: 2,
  },
  infoCoords: {
    fontSize: 11,
    color: '#6b7280',
  },
  openButton: {
    backgroundColor: '#4285F4',
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 4,
  },
  openButtonText: {
    color: 'white',
    fontSize: 16,
    fontWeight: '600',
  },
});
