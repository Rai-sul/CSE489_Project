# Google Maps Android Setup

## API Key Configuration

Two keys, both in the same Google Cloud project:

| Key | Where it lives | Allowed APIs |
|---|---|---|
| App key | `GOOGLE_MAPS_ANDROID_API_KEY`, read by `app.config.js` when the Android app is built and written into the manifest | Maps SDK for Android only (free) |
| Server key | `GOOGLE_MAPS_API_KEY` in the server's environment | Directions API, Routes API, Places API (New), Geocoding API |

The app key is not an `EXPO_PUBLIC_` variable, so it never lands in the JS
bundle. The app makes no paid Google calls: place search, address lookup and
routes all come from the server.

- Local builds: put `GOOGLE_MAPS_ANDROID_API_KEY=...` in `Client/CarPoolApp/.env`
  (or `Client/DriverApp/.env`).
- EAS builds: `.env` is gitignored, so EAS never receives it. The key is a
  **sensitive** EAS environment variable in both EAS projects (`ridepool` and
  `DriverApp`), for development, preview and production. To set or change it,
  run this in each app folder:

  ```bash
  eas env:set --name GOOGLE_MAPS_ANDROID_API_KEY --value <key> \
    --environment development --environment preview --environment production \
    --visibility sensitive --non-interactive
  ```

The Android build stops with a clear error if the variable is missing. Never
commit a key, and never put it in `eas.json` (that file is committed).

To rotate the key: put the new key in both `.env` files and in both EAS
projects, build both apps, and only then delete the old key.

## Troubleshooting Blank Maps

### Map is completely blank
- **Cause**: The MapView component doesn't have proper dimensions
- **Fix**: Use `...StyleSheet.absoluteFillObject` for the map style

### Map shows gray background but has Google logo
- **Cause**: API key is configured but Maps SDK for Android is not enabled
- **Fix**: Enable "Maps SDK for Android" in Google Cloud Console

### Map shows "For development purposes only" watermark
- **Cause**: Billing is not enabled on the Google Cloud project
- **Fix**: Enable billing in Google Cloud Console

### Steps to verify API key setup

1. Go to Google Cloud Console: https://console.cloud.google.com/
2. Select your project
3. Navigate to APIs & Services > Enabled APIs
4. Verify "Maps SDK for Android" is listed and enabled
5. Navigate to APIs & Services > Credentials
6. Verify the API key exists and has no restrictive restrictions that block your app
7. If the key is restricted to Android apps, list each package
   (`com.ridepool.carpoolapp`, `com.ridepool.driverapp`) with the SHA-1 of the
   keystore that signs it. EAS builds are signed with the EAS keystore (see
   `eas credentials -p android`); local builds use the debug keystore. A
   missing SHA-1 gives a grey map with no tiles.

### Rebuilding after changes

After modifying API key configuration, rebuild the native app:

```bash
npx expo prebuild --clean
npx expo run:android
```

## react-native-maps Configuration

The app uses `PROVIDER_GOOGLE` to explicitly use Google Maps on Android:

```typescript
import MapView, { PROVIDER_GOOGLE } from 'react-native-maps';

<MapView
  provider={PROVIDER_GOOGLE}
  style={{ ...StyleSheet.absoluteFillObject }}
  // ...
/>
```
