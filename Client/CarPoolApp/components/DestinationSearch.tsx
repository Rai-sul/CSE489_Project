import React, { useState } from 'react';
import { View, Text, Modal, TouchableOpacity, ScrollView, KeyboardAvoidingView, ActivityIndicator } from 'react-native';
import { MapPin, Search, Clock, Star, X, Navigation } from './Icons';
import { Button } from './ui/button';
import { Input } from './ui/input';
import type { Destination } from '../contexts/GlobalContext';
import type { LatLng, PlaceSuggestion } from '../services/maps.service';
import { currentPlace, usePlaceSearch } from '../hooks/usePlaceSearch';

type DestinationSearchProps = {
  isOpen: boolean;
  onClose: () => void;
  onSelectDestination: (destination: Destination) => void;
  // The rider's position, so nearby places rank first.
  near?: LatLng;
};

const popularDestinations = [
  { name: 'Airport', address: 'Hazrat Shahjalal International Airport', latitude: 23.8513, longitude: 90.4089 },
  { name: 'Dhanmondi Lake', address: 'Dhanmondi, Dhaka 1209', latitude: 23.7461, longitude: 90.3742 },
  { name: 'Banani 11', address: 'Banani, Dhaka 1213', latitude: 23.7937, longitude: 90.4066 },
  { name: 'Mirpur 10', address: 'Mirpur, Dhaka 1216', latitude: 23.8069, longitude: 90.3687 },
  { name: 'Mohakhali DOHS', address: 'Mohakhali, Dhaka 1206', latitude: 23.7808, longitude: 90.4064 },
];

export default function DestinationSearch({ isOpen, onClose, onSelectDestination, near }: DestinationSearchProps) {
  const search = usePlaceSearch(isOpen, near);
  const [isPicking, setIsPicking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [isGettingCurrentLocation, setIsGettingCurrentLocation] = useState(false);

  // Popular places that match the text, when the search found nothing.
  const needle = search.query.trim().toLowerCase();
  const filteredDestinations = search.hasSearched && search.results.length === 0
    ? popularDestinations.filter(
        (dest) =>
          dest.name.toLowerCase().includes(needle) ||
          dest.address.toLowerCase().includes(needle)
      )
    : [];

  const handleSelect = (destination: Destination) => {
    onSelectDestination(destination);
    onClose();
    search.reset();
    setNotice(null);
  };

  const handleSuggestionSelect = async (suggestion: PlaceSuggestion) => {
    setIsPicking(true);
    const location = await search.resolve(suggestion);
    setIsPicking(false);
    if (location) {
      handleSelect(location);
    } else {
      setNotice("Couldn't get that place right now. Please try again.");
    }
  };

  const getCurrentLocation = async () => {
    setIsGettingCurrentLocation(true);
    try {
      const place = await currentPlace();
      if (place === 'no-permission') {
        setNotice('Allow location access to use your current location.');
      } else {
        handleSelect(place);
      }
    } catch (error) {
      console.error('Location error:', error);
      setNotice("Couldn't get your location. Please try again.");
    } finally {
      setIsGettingCurrentLocation(false);
    }
  };

  const isLoading = search.isSearching || isPicking;
  const busyNotice = search.limited && search.results.length === 0
    ? 'Search is busy right now. Try a saved or popular place.'
    : null;

  const renderPlace = (place: PlaceSuggestion, index: number) => (
    <TouchableOpacity
      key={`${place.source}-${place.placeId ?? place.address}-${index}`}
      onPress={() => handleSuggestionSelect(place)}
      className="p-3 flex-row items-start gap-3 bg-gray-50 rounded-xl"
      activeOpacity={0.7}
      disabled={isPicking}
    >
      <View className="w-10 h-10 bg-red-100 rounded-full items-center justify-center">
        <MapPin className="w-5 h-5" color="#ef4444" />
      </View>
      <View className="flex-1">
        <Text className="font-medium">{place.name}</Text>
        <Text className="text-sm text-gray-500" numberOfLines={2}>
          {place.address}
        </Text>
      </View>
    </TouchableOpacity>
  );

  const renderLocalPlace = (dest: Destination, idx: number) => (
    <TouchableOpacity
      key={idx}
      onPress={() => handleSelect(dest)}
      className="p-3 flex-row items-start gap-3 bg-gray-50 rounded-xl"
      activeOpacity={0.7}
    >
      <View className="w-10 h-10 bg-gray-100 rounded-full items-center justify-center">
        <MapPin className="w-5 h-5" color="#6b7280" />
      </View>
      <View className="flex-1">
        <Text className="font-medium">{dest.name}</Text>
        <Text className="text-sm text-gray-500">{dest.address}</Text>
      </View>
    </TouchableOpacity>
  );

  return (
    <Modal
      visible={isOpen}
      animationType="slide"
      transparent={true}
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior="height"
        className="flex-1"
      >
        <View className="flex-1 bg-black/50">
          <TouchableOpacity
            className="flex-1"
            activeOpacity={1}
            onPress={onClose}
          />
          <View className="bg-white rounded-t-3xl h-[90%]">
          {/* Header */}
          <View className="flex-row items-center gap-3 p-4 border-b border-gray-200">
            <Button
              variant="ghost"
              size="icon"
              onPress={onClose}
              className="rounded-full h-10 w-10"
            >
              <X className="w-5 h-5" color="#000" />
            </Button>
            <View className="flex-1 relative">
              <View className="absolute left-3 top-0 bottom-0 justify-center z-10" style={{ pointerEvents: 'none' }}>
                <Search className="w-5 h-5" color="#9ca3af" />
              </View>
              <Input
                autoFocus
                placeholder="Where to?"
                value={search.query}
                onChangeText={search.setQuery}
                className="pl-10 h-12"
              />
            </View>
          </View>

          {/* Current Location */}
          <View className="border-b border-gray-200">
            <TouchableOpacity
              onPress={getCurrentLocation}
              className="p-4 flex-row items-center gap-3"
              activeOpacity={0.7}
              disabled={isGettingCurrentLocation}
            >
              <View className="w-10 h-10 bg-red-100 rounded-full items-center justify-center">
                {isGettingCurrentLocation ? (
                  <ActivityIndicator size="small" color="#ef4444" />
                ) : (
                  <Navigation className="w-5 h-5" color="#ef4444" />
                )}
              </View>
              <View className="flex-1">
                <Text className="font-medium">Use Current Location</Text>
                <Text className="text-sm text-gray-500">Via GPS</Text>
              </View>
            </TouchableOpacity>
          </View>

          {/* Scrollable Content */}
          <ScrollView className="flex-1" showsVerticalScrollIndicator={false}>
            {/* Loading State */}
            {isLoading && (
              <View className="p-4 items-center">
                <ActivityIndicator size="small" color="#ef4444" />
                <Text className="text-gray-500 mt-2">Searching...</Text>
              </View>
            )}

            {(notice || busyNotice) && (
              <View className="px-4 pt-4">
                <Text className="text-sm text-gray-500 text-center">{notice || busyNotice}</Text>
              </View>
            )}

            {/* Search Results */}
            {search.query && search.results.length > 0 && (
              <View className="p-4 gap-3">
                <View className="flex-row items-center gap-2">
                  <Search className="w-4 h-4" color="#6b7280" />
                  <Text className="text-sm font-semibold text-gray-600">Search Results</Text>
                </View>
                <View className="gap-2">
                  {search.results.map(renderPlace)}
                </View>
              </View>
            )}

            {/* Saved places and recent trips (only when no search query) */}
            {!search.query && search.yourPlaces.length > 0 && (
              <View className="p-4 gap-3">
                <View className="flex-row items-center gap-2">
                  <Clock className="w-4 h-4" color="#6b7280" />
                  <Text className="text-sm font-semibold text-gray-600">Saved & recent</Text>
                </View>
                <View className="gap-2">
                  {search.yourPlaces.map(renderPlace)}
                </View>
              </View>
            )}

            {/* Popular Destinations (when no search query) */}
            {!search.query && (
              <View className="p-4 gap-3">
                <View className="flex-row items-center gap-2">
                  <Star className="w-4 h-4" color="#6b7280" />
                  <Text className="text-sm font-semibold text-gray-600">Popular Destinations</Text>
                </View>
                <View className="gap-2">
                  {popularDestinations.map(renderLocalPlace)}
                </View>
              </View>
            )}

            {/* Popular places matching the text, when the search found nothing */}
            {filteredDestinations.length > 0 && !isLoading && (
              <View className="p-4 gap-3">
                <View className="flex-row items-center gap-2">
                  <Search className="w-4 h-4" color="#6b7280" />
                  <Text className="text-sm font-semibold text-gray-600">Local Results</Text>
                </View>
                <View className="gap-2">
                  {filteredDestinations.map(renderLocalPlace)}
                </View>
              </View>
            )}

            {/* No Results */}
            {search.hasSearched && !isLoading && search.results.length === 0 && filteredDestinations.length === 0 && !busyNotice && (
              <View className="items-center py-8">
                <Text className="text-gray-500">No destinations found</Text>
                <Text className="text-sm text-gray-400">Try a different search</Text>
              </View>
            )}
          </ScrollView>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
