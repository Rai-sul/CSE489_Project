// App entry. Background tasks must be defined before the app renders,
// including when Android starts the app in the background to deliver a trip
// location to the task. Expo Router's entry is imported last.
import './src/services/tripLocation';
import 'expo-router/entry';
