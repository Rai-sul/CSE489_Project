import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { parseTrustProxy } from '../../src/config/env';

const serverRoot = path.resolve(__dirname, '../..');

describe('Dockerfile', () => {
  it('starts the file that the build produces from src/app.ts', () => {
    const dockerfile = readFileSync(path.join(serverRoot, 'Dockerfile'), 'utf8');
    const cmd = dockerfile.match(/^CMD \[(.*)\]\s*$/m)?.[1];
    const pkg = JSON.parse(readFileSync(path.join(serverRoot, 'package.json'), 'utf8'));

    expect(JSON.parse(`[${cmd}]`)).toEqual(['node', 'dist/app.js']);
    expect(pkg.main).toBe('dist/app.js');
    expect(existsSync(path.join(serverRoot, 'src/app.ts'))).toBe(true);
  });
});

describe('TRUST_PROXY', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['true', true],
    ['0', 0],
    ['1', 1],
    ['2', 2],
    ['loopback', 'loopback'],
    ['10.0.0.0/8, 127.0.0.1', '10.0.0.0/8, 127.0.0.1'],
  ])('%j becomes the Express setting %j', (value, expected) => {
    expect(parseTrustProxy(value)).toEqual(expected);
  });
});
