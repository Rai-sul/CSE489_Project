import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

// A small stand-in for Supabase Auth and PostgREST. The real supabase-js
// clients talk to it, so their in-memory session handling, which caused the
// bug, runs as it does in production.
const fakeSupabaseReady = vi.hoisted(async () => {
  const http = await import('node:http');
  const { randomUUID } = await import('node:crypto');

  interface Account { id: string; email: string; password: string }
  interface Session { userId: string; accessToken: string; refreshToken: string; ended: boolean }

  const accounts = new Map<string, Account>();
  const sessions: Session[] = [];
  const signInOutage = new Set<string>();
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const accountById = (id: string) => [...accounts.values()].find((account) => account.id === id)!;

  const userJson = (account: Account) => ({
    id: account.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: account.email,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    identities: [],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  });

  const startSession = (account: Account) => {
    const expiresAt = nowSeconds() + 3600;
    const session: Session = {
      userId: account.id,
      // An HS256 header makes getClaims ask this server, as with Supabase's legacy tokens.
      accessToken: [
        encode({ alg: 'HS256', typ: 'JWT' }),
        encode({
          sub: account.id,
          email: account.email,
          role: 'authenticated',
          aud: 'authenticated',
          exp: expiresAt,
          session_id: randomUUID(),
        }),
        'c2lnbmF0dXJl',
      ].join('.'),
      refreshToken: randomUUID(),
      ended: false,
    };
    sessions.push(session);
    return {
      access_token: session.accessToken,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: expiresAt,
      refresh_token: session.refreshToken,
      user: userJson(account),
    };
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const body = raw ? JSON.parse(raw) : {};
      const reply = (status: number, json?: object) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(json ? JSON.stringify(json) : undefined);
      };
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      const session = sessions.find((s) => s.accessToken === bearer && !s.ended);
      const noSession = () =>
        reply(403, { code: 403, error_code: 'session_not_found', msg: 'Session from session_id claim in JWT does not exist' });

      switch (`${req.method} ${url.pathname}`) {
        case 'POST /auth/v1/token': {
          if (url.searchParams.get('grant_type') === 'password') {
            if (signInOutage.has(body.email)) {
              return reply(503, { code: 503, msg: 'Service Unavailable' });
            }
            const account = accounts.get(body.email);
            return account && account.password === body.password
              ? reply(200, startSession(account))
              : reply(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
          }
          const old = sessions.find((s) => s.refreshToken === body.refresh_token && !s.ended);
          if (!old) {
            return reply(400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
          }
          old.ended = true;
          return reply(200, startSession(accountById(old.userId)));
        }
        case 'POST /auth/v1/verify': {
          const account = accounts.get(String(body.token_hash).replace('verify-', ''));
          return account
            ? reply(200, startSession(account))
            : reply(403, { code: 403, error_code: 'otp_expired', msg: 'Token has expired or is invalid' });
        }
        case 'GET /auth/v1/user':
          return session ? reply(200, userJson(accountById(session.userId))) : noSession();
        case 'PUT /auth/v1/user': {
          if (!session) return noSession();
          const account = accountById(session.userId);
          if (body.password) {
            account.password = body.password;
            // Like Supabase, a new password ends every other session of the user.
            for (const s of sessions) {
              if (s.userId === account.id && s !== session) s.ended = true;
            }
          }
          return reply(200, userJson(account));
        }
        case 'POST /auth/v1/logout': {
          if (!session) return noSession();
          const everywhere = url.searchParams.get('scope') === 'global';
          for (const s of sessions) {
            if (s === session || (everywhere && s.userId === session.userId)) s.ended = true;
          }
          res.writeHead(204);
          return res.end();
        }
        case 'POST /auth/v1/admin/users': {
          const account = { id: randomUUID(), email: body.email, password: body.password };
          accounts.set(account.email, account);
          return reply(200, userJson(account));
        }
        default:
          if (url.pathname.startsWith('/rest/v1/')) {
            // Profile reads get a plain rider; inserts just succeed.
            return req.method === 'GET'
              ? reply(200, { id: url.searchParams.get('id')?.replace('eq.', ''), is_driver: false })
              : reply(201);
          }
          return reply(404, { code: 404, msg: `No fake for ${req.method} ${url.pathname}` });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server,
    addAccount: (email: string, password: string) => {
      accounts.set(email, { id: randomUUID(), email, password });
    },
    // A session made straight on the fake, without going through the server.
    sessionFor: (email: string) => startSession(accounts.get(email)!),
    failSignInsFor: (email: string) => {
      signInOutage.add(email);
    },
  };
});

vi.mock('../../src/config/env', async () => ({
  config: {
    supabase: { url: (await fakeSupabaseReady).url, anonKey: 'anon-key', serviceRoleKey: 'service-role-key' },
    trustProxy: false,
    rateLimit: { ipMaxPer15Min: 10000, userMaxPer15Min: 10000 },
    maps: { requestsPerMinutePerUser: 60 },
  },
}));

import authRoutes from '../../src/routes/auth.routes';
import { authenticateStrict } from '../../src/middleware/auth';
import { supabase, supabaseAdmin } from '../../src/config/supabase';

let fakeSupabase: Awaited<typeof fakeSupabaseReady>;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  fakeSupabase = await fakeSupabaseReady;
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  // Answers only while Supabase still considers the session live.
  app.get('/api/probe', authenticateStrict, (req: any, res) => res.json({ id: req.user.id }));

  server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => fakeSupabase.server.close(resolve));
});

// Start each test with nothing remembered on the server's shared clients.
beforeEach(async () => {
  await supabase.auth.signOut({ scope: 'local' });
  await supabaseAdmin.auth.signOut({ scope: 'local' });
});

const post = (path: string, body: object, token?: string) =>
  fetch(`${baseUrl}/api/auth${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

const logIn = async (email: string, password: string): Promise<{ access_token: string }> => {
  const response = await post('/login', { email, password });
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: { session: { access_token: string } } }).data.session;
};

const canLogIn = async (email: string, password: string) => (await post('/login', { email, password })).status === 200;

const probe = (token: string) => fetch(`${baseUrl}/api/probe`, { headers: { Authorization: `Bearer ${token}` } });

const sharedClientSessions = async () => [
  (await supabase.auth.getSession()).data.session,
  (await supabaseAdmin.auth.getSession()).data.session,
];

describe('change-password', () => {
  it("changes the caller's password, not the password of whoever logged in last", async () => {
    fakeSupabase.addAccount('alice@example.com', 'Alice-Pass1');
    fakeSupabase.addAccount('bob@example.com', 'Bob-Pass1');
    const alice = await logIn('alice@example.com', 'Alice-Pass1');
    await logIn('bob@example.com', 'Bob-Pass1');

    const response = await post(
      '/change-password',
      { current_password: 'Alice-Pass1', new_password: 'Alice-Pass2' },
      alice.access_token,
    );

    expect(response.status).toBe(200);
    expect(await canLogIn('alice@example.com', 'Alice-Pass2')).toBe(true);
    expect(await canLogIn('bob@example.com', 'Bob-Pass1')).toBe(true);
    expect(await sharedClientSessions()).toEqual([null, null]);
  });

  it('keeps the caller signed in through the new session it returns', async () => {
    fakeSupabase.addAccount('lena@example.com', 'Lena-Pass1');
    const lena = await logIn('lena@example.com', 'Lena-Pass1');

    const response = await post(
      '/change-password',
      { current_password: 'Lena-Pass1', new_password: 'Lena-Pass2' },
      lena.access_token,
    );

    // Supabase ends the user's other sessions, the app's current one included,
    // so the app carries on with the session it gets back.
    const { session } = ((await response.json()) as { data: { session: { access_token: string } } }).data;
    expect((await probe(session.access_token)).status).toBe(200);
  });

  it('reports a Supabase outage as a failure, not as a wrong password', async () => {
    fakeSupabase.addAccount('kim@example.com', 'Kim-Pass1');
    const kim = fakeSupabase.sessionFor('kim@example.com');
    fakeSupabase.failSignInsFor('kim@example.com');

    const response = await post(
      '/change-password',
      { current_password: 'Kim-Pass1', new_password: 'Kim-Pass2' },
      kim.access_token,
    );

    expect(response.status).toBe(503);
  });

  it('refuses a wrong current password and keeps the old one', async () => {
    fakeSupabase.addAccount('carol@example.com', 'Carol-Pass1');
    const carol = await logIn('carol@example.com', 'Carol-Pass1');

    const response = await post(
      '/change-password',
      { current_password: 'Wrong-Pass1', new_password: 'Carol-Pass2' },
      carol.access_token,
    );

    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('INVALID_CURRENT_PASSWORD');
    expect(await canLogIn('carol@example.com', 'Carol-Pass1')).toBe(true);
  });
});

describe('logout', () => {
  it("ends the caller's session on this device only, and nobody else's", async () => {
    fakeSupabase.addAccount('dave@example.com', 'Dave-Pass1');
    fakeSupabase.addAccount('erin@example.com', 'Erin-Pass1');
    const davePhone = await logIn('dave@example.com', 'Dave-Pass1');
    const daveTablet = await logIn('dave@example.com', 'Dave-Pass1');
    const erin = await logIn('erin@example.com', 'Erin-Pass1');

    expect((await post('/logout', {}, davePhone.access_token)).status).toBe(200);

    expect((await probe(davePhone.access_token)).status).toBe(401);
    expect((await probe(daveTablet.access_token)).status).toBe(200);
    expect((await probe(erin.access_token)).status).toBe(200);
  });
});

describe("the server's shared Supabase client", () => {
  it('holds no session after a login', async () => {
    fakeSupabase.addAccount('frank@example.com', 'Frank-Pass1');

    await logIn('frank@example.com', 'Frank-Pass1');

    expect(await sharedClientSessions()).toEqual([null, null]);
  });

  it('holds no session after a token refresh', async () => {
    fakeSupabase.addAccount('gina@example.com', 'Gina-Pass1');
    const { refresh_token } = fakeSupabase.sessionFor('gina@example.com');

    expect((await post('/refresh', { refresh_token })).status).toBe(200);

    expect(await sharedClientSessions()).toEqual([null, null]);
  });

  it('holds no session after registration', async () => {
    const response = await post('/register', {
      email: 'hasan@example.com',
      password: 'Hasan-Pass1',
      first_name: 'Hasan',
      last_name: 'Ali',
      gender: 'MALE',
    });

    expect(response.status).toBe(201);
    expect(await sharedClientSessions()).toEqual([null, null]);
  });

  it('holds no session after email verification', async () => {
    fakeSupabase.addAccount('ivy@example.com', 'Ivy-Pass1');

    const response = await fetch(`${baseUrl}/api/auth/verify-email?token=verify-ivy@example.com&type=email`);

    expect(response.status).toBe(200);
    expect(await sharedClientSessions()).toEqual([null, null]);
  });
});

describe('per-request Supabase clients', () => {
  it('start no refresh timer, which would keep each one alive for good', async () => {
    fakeSupabase.addAccount('max@example.com', 'Max-Pass1');
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    try {
      await logIn('max@example.com', 'Max-Pass1');

      expect(setIntervalSpy).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });
});
