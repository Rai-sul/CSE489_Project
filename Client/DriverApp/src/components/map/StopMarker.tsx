import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Marker } from 'react-native-maps';

type LatLng = { latitude: number; longitude: number };

// Long enough for the badge to draw before the marker stops redrawing it.
const ICON_DRAW_MS = 500;

/**
 * A stop of the trip on the map, numbered by its place in the stored order.
 * Pickups are green and drop-offs red; a done stop is dimmed.
 */
export default function StopMarker({
  coordinate,
  label,
  title,
  kind,
  done = false,
}: {
  coordinate: LatLng;
  label: string;
  title?: string;
  kind: 'pickup' | 'dropoff';
  done?: boolean;
}) {
  const [iconDrawn, setIconDrawn] = useState(false);

  // Android copies a custom marker view into a bitmap; copying stops once the
  // badge has drawn, and starts again when it changes.
  useEffect(() => {
    setIconDrawn(false);
    const timer = setTimeout(() => setIconDrawn(true), ICON_DRAW_MS);
    return () => clearTimeout(timer);
  }, [label, kind, done]);

  return (
    <Marker coordinate={coordinate} title={title} anchor={{ x: 0.5, y: 0.5 }} tracksViewChanges={!iconDrawn}>
      <View
        testID={`stop-marker-${label}`}
        style={[styles.badge, kind === 'pickup' ? styles.pickup : styles.dropoff, done && styles.done]}
      >
        <Text style={styles.label}>{label}</Text>
      </View>
    </Marker>
  );
}

const styles = StyleSheet.create({
  badge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2,
    borderColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
  },
  pickup: { backgroundColor: '#22C55E' },
  dropoff: { backgroundColor: '#EF4444' },
  done: { opacity: 0.45 },
  label: { color: '#FFFFFF', fontWeight: '700', fontSize: 13 },
});
