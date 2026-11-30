# App Permissions Configuration

## Overview

This document describes all permissions configured in `app.json` for the CarPoolApp.
Both apps ship for Android only (`"platforms": ["android"]`).

## Android Permissions

| Permission | Purpose |
|------------|---------|
| `ACCESS_COARSE_LOCATION` | Approximate location for finding nearby rides |
| `ACCESS_FINE_LOCATION` | Precise location for ride tracking and navigation |
| `ACCESS_BACKGROUND_LOCATION` | Background location for continuous ride tracking |
| `FOREGROUND_SERVICE` | Required for location updates while app is in foreground |
| `FOREGROUND_SERVICE_LOCATION` | Foreground service specifically for location |
| `RECEIVE_BOOT_COMPLETED` | Re-schedule notifications after device restart |
| `VIBRATE` | Vibration feedback for notifications |
| `INTERNET` | Network access for API calls |
| `ACCESS_NETWORK_STATE` | Check network connectivity |

## Plugins Configuration

### react-native-maps

Google Maps on Android. The Maps SDK key is written into the Android manifest
at build time by `app.config.js` (see [google-maps-setup.md](./google-maps-setup.md)).

### expo-location

Location access. The Android permissions it needs are listed in `app.json`
above.

### expo-notifications

Enables push notifications with:
- Custom notification color (#4285F4)
- Default notification channel

### expo-splash-screen

Configures app launch screen.

## Context7 References

- Library: /expo/expo (SDK 54)
- Library: /react-native-maps/react-native-maps
- Docs: https://docs.expo.dev/versions/latest/sdk/notifications
- Docs: https://github.com/expo/expo/blob/main/packages/expo-location/README.md

## Last Updated

2026-01-21T19:49:26Z
