import { Request, Response, NextFunction } from 'express';
import { supabase } from '../config/supabase';
import { userLimiter } from './rateLimiter';

// The only user fields the server reads; both login checks fill just these.
export interface AuthUser {
  id: string;
  email?: string;
}

export interface AuthRequest extends Request {
  user?: AuthUser;
}

type VerifyToken = (token: string) => Promise<AuthUser | null>;

export const bearerToken = (req: Request): string | null => {
  const authHeader = req.headers.authorization;
  return authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null;
};

// Checks the token's signature here, against Supabase's public keys (downloaded
// once and cached), so there is no network call per request. It can't see a
// logout or a block until the token expires.
const verifyLocally: VerifyToken = async (token) => {
  try {
    const { data, error } = await supabase.auth.getClaims(token);
    const claims = data?.claims;
    if (error || !claims?.sub) {
      return null;
    }
    return { id: claims.sub, email: claims.email };
  } catch {
    // getClaims throws, instead of returning an error, on an expired or garbled token.
    return null;
  }
};

// Asks Supabase Auth on every request, so logouts and blocks count at once.
const verifyWithSupabase: VerifyToken = async (token) => {
  const { data: { user }, error } = await supabase.auth.getUser(token);
  return error || !user ? null : { id: user.id, email: user.email };
};

const requireLogin = (verify: VerifyToken) => async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const token = bearerToken(req);

    if (!token) {
      return res.status(401).json({ error: 'Missing or invalid authorization header' });
    }

    const user = await verify(token);

    if (!user) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    req.user = user;
    // Every logged-in route shares one per-user budget.
    return userLimiter(req, res, next);
  } catch (error) {
    next(error);
  }
};

export const authenticate = requireLogin(verifyLocally);

// Payments, wallet and account changes: a logged-out or blocked user is
// stopped at once instead of when their token expires.
export const authenticateStrict = requireLogin(verifyWithSupabase);

export const authenticateToken = authenticate;

export const optionalAuth = async (
  req: AuthRequest,
  _res: Response,
  next: NextFunction
) => {
  const token = bearerToken(req);
  const user = token ? await verifyLocally(token) : null;

  if (user) {
    req.user = user;
  }

  next();
};
