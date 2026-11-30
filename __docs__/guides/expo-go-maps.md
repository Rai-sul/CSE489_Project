# Expo Go Map Compatibility

## Problem

`react-native-maps` requires native modules that are not included in Expo Go. When running the app in Expo Go, the map components crash with:

```
TurboModuleRegistry.getEnforcing(...): 'AIRMapManager' could not be found
```

## Solution

Implemented a conditional loading system that:

1. Detects Expo Go environment using `Constants.appOwnership === 'expo'`
2. Shows a simple card in Expo Go: the pickup and destination coordinates and an "Open in Google Maps" button
3. Uses native react-native-maps in development builds - Full interactive map experience

## Components Updated

### StaticMapView.tsx (New)

A pure JavaScript fallback card. It makes no Google API calls and needs no key
(the app carries none for Google's paid web-service APIs). Features:
- Shows the pickup and destination coordinates
- Provides "Open in Google Maps" button for full interaction (a free link)
- Works in Expo Go and in development builds

### GoogleMapView.tsx

Conditional loading:
- In Expo Go: Renders `StaticMapView` (no live map, so no gliding driver car)
- In development and production builds: Renders native `react-native-maps`

## Environment Detection

```typescript
import Constants from 'expo-constants';

const isExpoGo = Constants.appOwnership === 'expo';

if (!isExpoGo) {
  const RNMaps = require('react-native-maps');
}
```

## API Key Configuration

The fallback card needs no key. The native map in Android builds reads
`GOOGLE_MAPS_ANDROID_API_KEY` at build time; see
[google-maps-setup.md](./google-maps-setup.md).

## Testing

1. Expo Go: Run `npx expo start` and scan QR code with Expo Go app
2. Development Build: Run `npx expo run:android`

## References

- Expo Go Limitations: https://docs.expo.dev/workflow/using-libraries/
- react-native-maps: https://github.com/react-native-maps/react-native-maps
