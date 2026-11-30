/* global jest, describe, it, expect, afterEach */
// app.config.js writes the Android Maps SDK key into the manifest at build time.
jest.mock('@expo/config-plugins', () => ({
  withAndroidManifest: (config, mod) => ({ ...config, androidManifestMod: mod }),
}));

const makeConfig = require('../app.config.js');

async function androidMetaData() {
  const config = makeConfig({ config: { name: 'CarPoolApp' } });
  const result = await config.androidManifestMod({
    modResults: { manifest: { application: [{ $: {} }] } },
  });
  return result.modResults.manifest.application[0]['meta-data'];
}

describe('Android Maps key in app.config.js', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('comes from GOOGLE_MAPS_ANDROID_API_KEY at build time', async () => {
    process.env.GOOGLE_MAPS_ANDROID_API_KEY = 'fake-android-key';

    expect(await androidMetaData()).toContainEqual({
      $: { 'android:name': 'com.google.android.geo.API_KEY', 'android:value': 'fake-android-key' },
    });
  });

  it('is never taken from an EXPO_PUBLIC_ variable, which would ship it in the JS bundle', async () => {
    delete process.env.GOOGLE_MAPS_ANDROID_API_KEY;
    process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY = 'fake-public-key';

    await expect(androidMetaData()).rejects.toThrow('GOOGLE_MAPS_ANDROID_API_KEY');
  });

  it('stops the Android build with a clear message when missing, rather than using a key from the code', async () => {
    delete process.env.GOOGLE_MAPS_ANDROID_API_KEY;
    delete process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY;

    await expect(androidMetaData()).rejects.toThrow('GOOGLE_MAPS_ANDROID_API_KEY');
  });
});
