import fs from 'fs';
import path from 'path';

// The app only draws the map; paid Google calls go through the server.
const APP_ROOT = path.resolve(__dirname, '..');
const SOURCE_DIRS = ['app', 'components', 'config', 'contexts', 'hooks', 'lib', 'services', 'store', 'utils'];

function sourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx|js|jsx)$/.test(entry.name) ? [full] : [];
  });
}

const files = SOURCE_DIRS.flatMap((dir) => sourceFiles(path.join(APP_ROOT, dir)));

it.each([
  ['a Google web API URL', /googleapis\.com/],
  ['the Google Maps JavaScript loader', /@react-google-maps\/api/],
  ['a Google key read from the JS bundle', /EXPO_PUBLIC_GOOGLE_MAPS_API_KEY/],
])('no app source file contains %s', (_label, pattern) => {
  const offenders = files
    .filter((file) => pattern.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(APP_ROOT, file));

  expect(offenders).toEqual([]);
});

// Google API keys start with "AIza" followed by 35 characters.
const GOOGLE_KEY = /AIza[0-9A-Za-z_-]{35}/;
const CONFIG_FILES = ['app.config.js', 'app.json', 'eas.json', '.env.example'];

it('no source or config file holds a Google API key', () => {
  const offenders = [...files, ...CONFIG_FILES.map((name) => path.join(APP_ROOT, name))]
    .filter((file) => fs.existsSync(file) && GOOGLE_KEY.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(APP_ROOT, file));

  expect(offenders).toEqual([]);
});
