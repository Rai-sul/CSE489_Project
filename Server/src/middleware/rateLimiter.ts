import { ipKeyGenerator, rateLimit, RateLimitRequestHandler } from 'express-rate-limit';
import { Express, Request, Response } from 'express';
import { logger } from '../utils/logger';
import { config } from '../config/env';
import type { AuthRequest } from './auth';

const isProduction = process.env.NODE_ENV === 'production';

const createLimitHandler = (limitType: string) => {
  return (req: Request, res: Response) => {
    logger.warn(`[RateLimiter] ${limitType} limit exceeded`, {
      ip: req.ip,
      userId: (req as AuthRequest).user?.id,
      path: req.path,
      method: req.method,
      userAgent: req.get('User-Agent'),
    });

    res.status(429).json({
      success: false,
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests. Please try again later.',
        retry_after_seconds: 60,
      },
      timestamp: new Date().toISOString(),
    });
  };
};

export const apiLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.rateLimit.ipMaxPer15Min,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests. Please try again later.',
    },
  },
  handler: createLimitHandler('API'),
  skip: (req) => req.path === '/health',
});

const userKey = (req: Request): string => {
  const userId = (req as AuthRequest).user?.id;
  return userId ? `user:${userId}` : ipKeyGenerator(req.ip ?? '');
};

// One budget per signed-in user, whatever IP the requests come from.
// The login checks in auth.ts run it as soon as req.user is known.
export const userLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.rateLimit.userMaxPer15Min,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  identifier: 'per-user',
  keyGenerator: userKey,
  handler: createLimitHandler('User'),
});

// Place search and address lookup, per signed-in user (mount after `authenticate`).
export const mapsLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 60 * 1000,
  limit: config.maps.requestsPerMinutePerUser,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  identifier: 'maps-per-user',
  keyGenerator: userKey,
  handler: createLimitHandler('Maps'),
});

// Login, register and password reset have no user yet, so they count per
// client IP and email together: riders sharing a carrier IP don't lock each
// other out.
const accountKey = (req: Request): string => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  return `${ipKeyGenerator(req.ip ?? '')}|${email}`;
};

export const authLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 60 * 1000,
  limit: isProduction ? 5 : 50,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  identifier: 'auth-per-account',
  keyGenerator: accountKey,
  message: {
    success: false,
    error: {
      code: 'AUTH_RATE_LIMIT_EXCEEDED',
      message: 'Too many authentication attempts. Please wait before trying again.',
    },
  },
  handler: createLimitHandler('Auth'),
  skipSuccessfulRequests: false,
});

// Looser cap on the same routes per IP alone, so one IP can't work through
// hundreds of accounts.
export const authIpLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 60 * 1000,
  limit: isProduction ? 60 : 600,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  identifier: 'auth-per-ip',
  handler: createLimitHandler('AuthIp'),
});

// Registration creates confirmed accounts, so it gets a tighter per-IP cap of
// its own on top of the two above.
export const registerLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 60 * 1000,
  limit: isProduction ? 10 : 100,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  identifier: 'register-per-ip',
  handler: createLimitHandler('Register'),
});

// Changing a password tries the current one, so cap the guesses per signed-in
// user (mount after the login check).
export const passwordChangeLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 60 * 1000,
  limit: isProduction ? 5 : 50,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  identifier: 'password-change-per-user',
  keyGenerator: userKey,
  handler: createLimitHandler('PasswordChange'),
});

export const passwordResetLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: isProduction ? 3 : 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'PASSWORD_RESET_LIMIT_EXCEEDED',
      message: 'Too many password reset attempts. Please try again in an hour.',
    },
  },
  handler: createLimitHandler('PasswordReset'),
});

// Pool search, per signed-in user (mount after `authenticate`).
export const searchLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 60 * 1000,
  limit: isProduction ? 5 : 50,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  identifier: 'search-per-user',
  keyGenerator: userKey,
  message: {
    success: false,
    error: {
      code: 'SEARCH_RATE_LIMIT_EXCEEDED',
      message: 'Too many search requests. Please slow down.',
    },
  },
  handler: createLimitHandler('Search'),
});

// Actions that move money (payments, top-ups, withdrawals), one budget per
// signed-in user across the payment and wallet routes. Mount after the login
// check; balance and history reads only count toward `userLimiter`.
export const paymentLimiter: RateLimitRequestHandler = rateLimit({
  windowMs: 60 * 1000,
  limit: isProduction ? 10 : 100,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  identifier: 'payments-per-user',
  keyGenerator: userKey,
  message: {
    success: false,
    error: {
      code: 'PAYMENT_RATE_LIMIT_EXCEEDED',
      message: 'Too many payment attempts. Please wait.',
    },
  },
  handler: createLimitHandler('Payment'),
});

/**
 * Proxy trust plus the limits that run before login. Behind a proxy, req.ip is
 * the client's address only once 'trust proxy' is set. Call it after the body
 * parser: the auth limits read the email. Per-user limits run after the login
 * check, in `authenticate` and on the routes themselves.
 */
export function applyRateLimits(app: Express): void {
  app.set('trust proxy', config.trustProxy);

  app.use('/api', apiLimiter);

  app.use('/api/auth/login', authIpLimiter, authLimiter);
  app.use('/api/auth/register', authIpLimiter, registerLimiter, authLimiter);
  app.use('/api/auth/reset-password', authIpLimiter, authLimiter);
}
