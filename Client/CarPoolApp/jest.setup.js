/* global jest */
require('@testing-library/jest-native/extend-expect');

// h3-js builds a utf-16le TextDecoder when it loads; the TextDecoder that
// jest-expo installs only knows utf-8. Node's handles both.
global.TextDecoder = require('util').TextDecoder;

// Mock Supabase
jest.mock('./lib/supabase', () => ({
  supabase: {
    auth: {
      signInWithOAuth: jest.fn(),
      signOut: jest.fn(),
      getUser: jest.fn(),
      getSession: jest.fn(),
    },
  },
  signInWithOAuth: jest.fn(),
  signOut: jest.fn(),
  getCurrentUser: jest.fn(),
  getSession: jest.fn(),
  oAuthProviders: ['google', 'facebook'],
}));

// Mock AsyncStorage
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

// Mock expo modules
jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}));

jest.mock('expo-router', () => ({
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    back: jest.fn(),
  }),
  useLocalSearchParams: () => ({}),
}));

// Mock react-native-maps. No React.createElement or JSX in here: nativewind's
// babel plugin rewrites those into a helper that jest.mock factories can't reference.
// Tests find these components with UNSAFE_getAllByType(Marker / Polyline).
jest.mock('react-native-maps', () => {
  const React = require('react');
  const MapView = React.forwardRef(function MapView(props, ref) {
    React.useImperativeHandle(ref, () => ({
      animateToRegion: jest.fn(),
      animateCamera: jest.fn(),
      fitToCoordinates: jest.fn(),
    }));
    return props.children ?? null;
  });
  return {
    __esModule: true,
    default: MapView,
    Marker: function Marker(props) {
      return props.children ?? null;
    },
    Polyline: function Polyline() {
      return null;
    },
    PROVIDER_DEFAULT: 'default',
    PROVIDER_GOOGLE: 'google',
  };
});

// Suppress console warnings in tests
global.console = {
  ...console,
  warn: jest.fn(),
  error: jest.fn(),
};
