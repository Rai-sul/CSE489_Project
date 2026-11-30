import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { MapMarker, Marker } from 'react-native-maps';
import { CarFront } from 'lucide-react-native';

type LatLng = { latitude: number; longitude: number };

const MIN_GLIDE_MS = 500;
const MAX_GLIDE_MS = 10_000;
// Long enough for the car icon to draw before the marker stops redrawing it.
const ICON_DRAW_MS = 500;

/** How long the car takes to glide to a new position. */
export function glideDuration(msSinceLastUpdate: number): number {
  return Math.min(MAX_GLIDE_MS, Math.max(MIN_GLIDE_MS, msSinceLastUpdate));
}

/**
 * The driver's car on the rider's map.
 *
 * Positions arrive about every 10 s. Instead of jumping, the car glides to
 * each one over the time since the previous one, using the Android map's own
 * marker animation, so there is no JS work per frame and no Google API call.
 */
export default function DriverMarker({ coordinate }: { coordinate: LatLng }) {
  const markerRef = useRef<MapMarker>(null);
  // After the first render the native marker owns the position: moves go
  // through animateMarkerToCoordinate, and changing this prop would jump.
  const [firstCoordinate] = useState(coordinate);
  const lastUpdateRef = useRef<number | null>(null);
  const [iconDrawn, setIconDrawn] = useState(false);

  const { latitude, longitude } = coordinate;
  useEffect(() => {
    const now = Date.now();
    const previousUpdateAt = lastUpdateRef.current;
    lastUpdateRef.current = now;
    if (previousUpdateAt === null) return;
    markerRef.current?.animateMarkerToCoordinate(
      { latitude, longitude },
      glideDuration(now - previousUpdateAt)
    );
  }, [latitude, longitude]);

  // Android copies a custom marker view into a bitmap. Copying on every frame
  // is expensive, so it stops once the icon has drawn.
  useEffect(() => {
    const timer = setTimeout(() => setIconDrawn(true), ICON_DRAW_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <Marker
      ref={markerRef}
      coordinate={firstCoordinate}
      title="Driver"
      anchor={{ x: 0.5, y: 0.5 }}
      tracksViewChanges={!iconDrawn}
    >
      <View style={styles.badge}>
        <CarFront size={18} color="#FFFFFF" strokeWidth={2.25} />
      </View>
    </Marker>
  );
}

const styles = StyleSheet.create({
  badge: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#3B82F6',
    borderWidth: 2,
    borderColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
  },
});
