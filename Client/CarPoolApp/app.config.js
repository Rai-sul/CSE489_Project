const { withAndroidManifest } = require('@expo/config-plugins');

// The Android Maps SDK key is read when the Android app is built and written
// into its manifest. It is not an EXPO_PUBLIC_ variable, so it never lands in
// the JS bundle. In Google Cloud, allow it only "Maps SDK for Android"; the
// paid web APIs are called by the server with its own key.

const withGoogleMapsApiKey = (config) => {
  return withAndroidManifest(config, async (config) => {
    const mainApplication = config.modResults.manifest.application[0];
    
    // Check if meta-data array exists
    if (!mainApplication['meta-data']) {
      mainApplication['meta-data'] = [];
    }
    
    // Check if Google Maps API key already exists
    const existingApiKey = mainApplication['meta-data'].find(
      (item) => item.$['android:name'] === 'com.google.android.geo.API_KEY'
    );
    
    if (!existingApiKey) {
      const apiKey = process.env.GOOGLE_MAPS_ANDROID_API_KEY;
      if (!apiKey) {
        throw new Error(
          'GOOGLE_MAPS_ANDROID_API_KEY is not set. The Android map needs it: put it in .env for local builds, or set it as an EAS environment variable.'
        );
      }
      mainApplication['meta-data'].push({
        $: {
          'android:name': 'com.google.android.geo.API_KEY',
          'android:value': apiKey,
        },
      });
    }
    
    return config;
  });
};

module.exports = ({ config }) => {
  return withGoogleMapsApiKey(config);
};
