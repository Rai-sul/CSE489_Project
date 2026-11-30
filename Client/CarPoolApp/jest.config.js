module.exports = {
  // The app ships for Android only, so tests resolve Android modules.
  preset: 'jest-expo/android',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  // A suite's first render loads its modules. On a cold transform cache
  // (fresh checkout, CI, or a preset change) with every suite transforming
  // in parallel, that alone can pass Jest's 5 s default.
  testTimeout: 30000,
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?)|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|react-navigation|@react-navigation/.*|react-native-svg|nativewind|react-native-css-interop|lucide-react-native|zustand|h3-js|@supabase/.*)',
  ],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/$1',
  },
  testMatch: ['**/__tests__/**/*.(test|spec).(ts|tsx|js)'],
};
