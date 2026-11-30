import { afterEach, describe, expect, it, vi } from 'vitest';
import express, { Express } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

vi.mock('../../src/config/env', () => ({
  config: {
    trustProxy: 1,
    rateLimit: { ipMaxPer15Min: 4, userMaxPer15Min: 2 },
    maps: { requestsPerMinutePerUser: 60 },
  },
}));

vi.mock('../../src/config/supabase', () => ({
  supabase: {
    auth: {
      getClaims: async (token: string) => ({
        data: {
          claims: { sub: token.replace('token-', 'user-'), email: 'rider@example.com', role: 'authenticated' },
          header: { alg: 'ES256', kid: 'key-1', typ: 'JWT' },
          signature: new Uint8Array(64),
        },
        error: null,
      }),
    },
  },
}));

import { applyRateLimits } from '../../src/middleware/rateLimiter';
import { authenticate } from '../../src/middleware/auth';

const servers: Server[] = [];

async function startApp(addRoutes: (app: Express) => void): Promise<string> {
  const app = express();
  applyRateLimits(app);
  addRoutes(app);
  const server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('rate limits behind a proxy', () => {
  it('counts each client IP from X-Forwarded-For separately, using the configured limit', async () => {
    const url = await startApp((app) => app.get('/api/ping', (_req, res) => res.json({ ok: true })));
    const hit = (ip: string) => fetch(`${url}/api/ping`, { headers: { 'X-Forwarded-For': ip } });

    for (let i = 0; i < 4; i++) {
      expect((await hit('203.0.113.10')).status).toBe(200);
    }
    expect((await hit('203.0.113.10')).status).toBe(429);

    // Another phone behind the same proxy still gets through.
    expect((await hit('203.0.113.11')).status).toBe(200);
  });

  it('limits a signed-in user even when their requests come from different IPs', async () => {
    const url = await startApp((app) => app.get('/api/me', authenticate, (_req, res) => res.json({ ok: true })));
    const hit = (ip: string) =>
      fetch(`${url}/api/me`, { headers: { Authorization: 'Bearer token-a', 'X-Forwarded-For': ip } });

    expect((await hit('198.51.100.1')).status).toBe(200);
    expect((await hit('198.51.100.2')).status).toBe(200);
    expect((await hit('198.51.100.3')).status).toBe(429);
  });

  it('does not let one busy user use up the limit of another user on the same IP', async () => {
    const url = await startApp((app) => app.get('/api/me', authenticate, (_req, res) => res.json({ ok: true })));
    const hit = (token: string) =>
      fetch(`${url}/api/me`, { headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': '192.0.2.50' } });

    expect((await hit('token-b')).status).toBe(200);
    expect((await hit('token-b')).status).toBe(200);
    expect((await hit('token-b')).status).toBe(429);

    expect((await hit('token-c')).status).toBe(200);
  });
});
