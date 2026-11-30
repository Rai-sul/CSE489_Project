import React from 'react';
import { ActivityIndicator, Text, TouchableOpacity, View } from 'react-native';
import type { PoolMatchSummary } from '../types';

/** A pool as the search lists it: only numbers the server worked out. */
export type PoolSearchResultData = PoolMatchSummary;

export interface CoRiderInfo {
  id: string;
  name?: string;
  pickupAddress?: string;
  pickupName?: string;
  pickupLat?: number;
  pickupLng?: number;
  dropoffAddress?: string;
  dropoffName?: string;
  dropoffLat?: number;
  dropoffLng?: number;
  distanceFromUser?: number;
}

interface AvailablePoolCardProps {
  pool: PoolSearchResultData;
  isSelected: boolean;
  onPress: () => void;
  coRiders?: CoRiderInfo[];
  userEstimate?: {
    fare: number;
    savings: number;
    durationMinutes: number;
    distanceKm?: number;
  } | null;
  previewLoading?: boolean;
  previewError?: string | null;
}

/** 1 → "1st", 2 → "2nd", 3 → "3rd", 4 → "4th". */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <View style={{ flex: 1, alignItems: 'center' }}>
      <Text style={{ fontSize: 16, fontWeight: '700', color: '#111827' }}>{value}</Text>
      <Text style={{ fontSize: 11, color: '#6b7280', textAlign: 'center' }}>{label}</Text>
    </View>
  );
}

export default function AvailablePoolCard({
  pool,
  isSelected,
  onPress,
  coRiders = [],
  userEstimate,
  previewLoading = false,
  previewError = null,
}: AvailablePoolCardProps) {
  const seatsLabel = `${pool.seatsLeft} ${pool.seatsLeft === 1 ? 'seat' : 'seats'} left`;
  const scheduledAt = pool.isAdvance && pool.scheduledPickupAt
    ? new Date(pool.scheduledPickupAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;

  return (
    <TouchableOpacity
      onPress={onPress}
      activeOpacity={0.85}
      style={{
        borderWidth: 2,
        borderColor: isSelected ? '#2563eb' : '#e5e7eb',
        borderRadius: 16,
        padding: 16,
        marginBottom: 12,
        backgroundColor: '#ffffff',
      }}
    >
      {/* Header: seats, and the pickup time for a scheduled pool */}
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <Text style={{ fontSize: 15, fontWeight: '600', color: '#111827' }}>{seatsLabel}</Text>
        <Text style={{ fontSize: 12, color: '#6b7280' }}>
          {scheduledAt ? `Scheduled ${scheduledAt} · ` : ''}
          {pool.currentPassengers}/{pool.maxPassengers} riders
        </Text>
      </View>

      {/* What joining means for you */}
      <View style={{ flexDirection: 'row' }}>
        <Stat value={`+${pool.yourExtraMinutes} min`} label="Extra for your trip" />
        <Stat value={ordinal(pool.yourPickupStop)} label="Your pickup stop" />
        <Stat value={`${pool.yourTripMinutes} min`} label="Your trip" />
      </View>

      {!pool.trafficChecked && (
        <Text style={{ fontSize: 11, color: '#9ca3af', marginTop: 8, textAlign: 'center' }}>
          No live traffic: times are for clear roads
        </Text>
      )}

      {isSelected && (
        <View style={{ marginTop: 12, borderTopWidth: 1, borderTopColor: '#f3f4f6', paddingTop: 12, gap: 6 }}>
          {previewLoading && <ActivityIndicator size="small" color="#2563eb" />}
          {previewError && <Text style={{ fontSize: 12, color: '#dc2626' }}>{previewError}</Text>}
          {userEstimate && (
            <Text style={{ fontSize: 14, color: '#111827' }}>
              ৳{userEstimate.fare} for you
              {userEstimate.savings > 0 ? ` · you save ৳${userEstimate.savings}` : ''}
            </Text>
          )}
          {coRiders.map((rider) => (
            <Text key={rider.id} style={{ fontSize: 12, color: '#4b5563' }} numberOfLines={1}>
              {rider.name || 'Co-rider'}: {rider.pickupName || rider.pickupAddress || 'Pickup'} → {rider.dropoffName || rider.dropoffAddress || 'Drop-off'}
            </Text>
          ))}
        </View>
      )}
    </TouchableOpacity>
  );
}
