import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const { stubController } = vi.hoisted(() => {
  // The limits under test are the production ones.
  vi.stubEnv('NODE_ENV', 'production');
  return {
    stubController: () =>
      new Proxy({}, {
        get: (_target, prop) => (prop === 'then' ? undefined : (_req: any, res: any) => res.json({ ok: true })),
      }),
  };
});

vi.mock('../../src/config/env', () => ({
  config: {
    trustProxy: 1,
    rateLimit: { ipMaxPer15Min: 10000, userMaxPer15Min: 10000 },
    maps: { requestsPerMinutePerUser: 60 },
  },
}));

// 'token-<name>' is a live session of user-<name>, whichever check a route uses.
vi.mock('../../src/config/supabase', () => ({
  supabase: {
    auth: {
      getClaims: async (jwt: string) => ({
        data: {
          claims: { sub: jwt.replace('token-', 'user-'), email: 'rider@example.com', role: 'authenticated' },
          header: { alg: 'ES256', kid: 'key-1', typ: 'JWT' },
          signature: new Uint8Array(64),
        },
        error: null,
      }),
      getUser: async (jwt: string) => ({
        data: { user: { id: jwt.replace('token-', 'user-'), email: 'rider@example.com' } },
        error: null,
      }),
    },
  },
  supabaseAdmin: {},
}));

vi.mock('../../src/controllers/pool.controller', () => ({ poolController: stubController() }));
vi.mock('../../src/controllers/payment.controller', () => ({ paymentController: stubController() }));
vi.mock('../../src/controllers/wallet.controller', () => ({ walletController: stubController() }));
vi.mock('../../src/controllers/auth.controller', () => ({ authController: stubController() }));

import { applyRateLimits } from '../../src/middleware/rateLimiter';
import poolRoutes from '../../src/routes/pool.routes';
import paymentRoutes from '../../src/routes/payment.routes';
import walletRoutes from '../../src/routes/wallet.routes';
import authRoutes from '../../src/routes/auth.routes';

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  applyRateLimits(app);
  app.use('/api/pools', poolRoutes);
  app.use('/api/payments', paymentRoutes);
  app.use('/api/wallet', walletRoutes);
  app.use('/api/auth', authRoutes);

  server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

interface Caller {
  ip: string;
  token?: string;
  body?: object;
}

const call = async (method: string, path: string, { ip, token, body }: Caller): Promise<number> => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'X-Forwarded-For': ip,
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return response.status;
};

const repeat = async (times: number, request: () => Promise<number>): Promise<number[]> => {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) {
    statuses.push(await request());
  }
  return statuses;
};

const SEARCH = '/api/pools/search?pickup_lat=23.78&pickup_lng=90.40&dropoff_lat=23.75&dropoff_lng=90.39&vehicle_type=CAR';

describe('pool search limit', () => {
  it('gives each rider 5 searches a minute, even when riders share one IP', async () => {
    const riderA = { ip: '203.0.113.1', token: 'token-search-a' };

    expect(await repeat(6, () => call('GET', SEARCH, riderA))).toEqual([200, 200, 200, 200, 200, 429]);

    // Another rider behind the same carrier IP is not affected.
    expect(await call('GET', SEARCH, { ip: '203.0.113.1', token: 'token-search-b' })).toBe(200);
    // Changing networks does not reset the first rider's count.
    expect(await call('GET', SEARCH, { ip: '198.51.100.1', token: 'token-search-a' })).toBe(429);
  });
});

describe('money limit', () => {
  it('allows 10 money actions a minute per user, shared across payments and wallet', async () => {
    const userA = { ip: '203.0.113.2', token: 'token-money-a' };
    const paths = ['/api/payments/process', '/api/wallet/topup', '/api/wallet/add-funds', '/api/wallet/withdraw', '/api/wallet/pay'];

    const statuses: number[] = [];
    for (const path of paths) {
      statuses.push(await call('POST', path, userA), await call('POST', path, userA));
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 200]);
    expect(await call('POST', '/api/wallet/topup', userA)).toBe(429);

    // Another user on the same IP still gets through.
    expect(await call('POST', '/api/payments/process', { ip: '203.0.113.2', token: 'token-money-b' })).toBe(200);
  });

  it('does not count balance and history reads toward the money limit', async () => {
    const user = { ip: '203.0.113.3', token: 'token-money-c' };

    for (const path of ['/api/wallet/balance', '/api/wallet/transactions', '/api/wallet/check-balance', '/api/payments/history']) {
      expect(await repeat(3, () => call('GET', path, user))).toEqual([200, 200, 200]);
    }
    // All 10 money actions are still available after those 12 reads.
    expect(await repeat(11, () => call('POST', '/api/wallet/topup', user))).toEqual([
      200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429,
    ]);
    // Reads keep working once the money limit is used up.
    expect(await call('GET', '/api/wallet/balance', user)).toBe(200);
  });
});

describe('change-password limit', () => {
  it('allows 5 password changes a minute per user, since each one tries the current password', async () => {
    const userA = {
      ip: '203.0.113.30',
      token: 'token-password-a',
      body: { current_password: 'Guess123', new_password: 'Secret123' },
    };

    expect(await repeat(6, () => call('POST', '/api/auth/change-password', userA))).toEqual([200, 200, 200, 200, 200, 429]);

    // Another user on the same IP is not affected.
    expect(await call('POST', '/api/auth/change-password', { ...userA, token: 'token-password-b' })).toBe(200);
  });
});

describe('login, register and reset-password limits', () => {
  const login = (ip: string, email: unknown) =>
    call('POST', '/api/auth/login', { ip, body: { email, password: 'Secret123' } });

  it('allows 5 tries a minute per account, without blocking other accounts on the same IP', async () => {
    expect(await repeat(6, () => login('203.0.113.20', 'rider1@example.com'))).toEqual([200, 200, 200, 200, 200, 429]);

    // Someone else behind the same IP can still sign in.
    expect(await login('203.0.113.20', 'rider2@example.com')).toBe(200);
    // Nor can tries from one IP lock the account out everywhere.
    expect(await login('198.51.100.20', 'rider1@example.com')).toBe(200);
  });

  it('counts login, register and reset-password together for one account', async () => {
    const rider = { ip: '203.0.113.21', body: { email: 'rider3@example.com', password: 'Secret123' } };

    expect([
      await call('POST', '/api/auth/register', rider),
      await call('POST', '/api/auth/register', rider),
      await call('POST', '/api/auth/reset-password', rider),
      await call('POST', '/api/auth/reset-password', rider),
      await call('POST', '/api/auth/login', rider),
      await call('POST', '/api/auth/login', rider),
    ]).toEqual([200, 200, 200, 200, 200, 429]);
  });

  it('treats email case and surrounding spaces as the same account', async () => {
    const ip = '203.0.113.22';

    expect([
      await login(ip, 'Rider4@Example.com'),
      await login(ip, ' rider4@example.com'),
      await login(ip, 'RIDER4@EXAMPLE.COM '),
      await login(ip, 'rider4@example.com'),
      await login(ip, 'rider4@EXAMPLE.com'),
      await login(ip, '  Rider4@example.COM  '),
    ]).toEqual([200, 200, 200, 200, 200, 429]);
  });

  it('lets one IP make at most 60 attempts a minute across all accounts', async () => {
    const ip = '203.0.113.23';

    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) {
      statuses.push(await login(ip, `many${i}@example.com`));
    }
    expect(statuses.filter((status) => status === 200)).toHaveLength(60);
    expect(statuses[60]).toBe(429);

    // Another IP is not affected.
    expect(await login('198.51.100.23', 'many0@example.com')).toBe(200);
  });

  it('lets one IP create at most 10 accounts a minute, without slowing its logins', async () => {
    const register = (ip: string, email: string) =>
      call('POST', '/api/auth/register', { ip, body: { email, password: 'Secret123' } });

    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push(await register('203.0.113.25', `new${i}@example.com`));
    }
    expect(statuses.filter((status) => status === 200)).toHaveLength(10);
    expect(statuses[10]).toBe(429);

    expect(await login('203.0.113.25', 'new0@example.com')).toBe(200);
    expect(await register('198.51.100.25', 'new11@example.com')).toBe(200);
  });

  it('still limits requests whose email is missing or not a string', async () => {
    const ip = '203.0.113.24';

    expect([
      await login(ip, undefined),
      await login(ip, ['a@example.com']),
      await login(ip, { $ne: '' }),
      await login(ip, 42),
      await login(ip, ''),
      await login(ip, undefined),
    ]).toEqual([200, 200, 200, 200, 200, 429]);
  });
});
