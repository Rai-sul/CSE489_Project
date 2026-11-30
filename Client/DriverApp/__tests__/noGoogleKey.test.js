/* global describe, it, expect, __dirname */
const fs = require('fs');
const path = require('path');

// Google API keys start with "AIza" followed by 35 characters.
const GOOGLE_KEY = /AIza[0-9A-Za-z_-]{35}/;
const APP_ROOT = path.resolve(__dirname, '..');

function files(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return /\.(ts|tsx|js|jsx|json)$/.test(entry.name) ? [full] : [];
  });
}

describe('DriverApp keys', () => {
  it('no source or config file holds a Google API key', () => {
    const candidates = [
      ...files(path.join(APP_ROOT, 'app')),
      ...files(path.join(APP_ROOT, 'src')),
      ...['app.config.js', 'app.json', 'eas.json', '.env.example'].map((name) => path.join(APP_ROOT, name)),
    ];

    const offenders = candidates
      .filter((file) => fs.existsSync(file) && GOOGLE_KEY.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(APP_ROOT, file));

    expect(offenders).toEqual([]);
  });
});
