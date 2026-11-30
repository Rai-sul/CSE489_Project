import { createClient } from '@supabase/supabase-js';
import { config } from './env';

if (!config.supabase.url || !config.supabase.anonKey) {
  throw new Error('Missing Supabase configuration');
}

export const supabase = createClient(
  config.supabase.url,
  config.supabase.anonKey
);

export const supabaseAdmin = createClient(
  config.supabase.url,
  config.supabase.serviceRoleKey
);

/**
 * A fresh client for one request's sign-in, token refresh or email check.
 * supabase-js remembers the session those calls return, so running them on the
 * shared `supabase` client would make its next caller act as that user. No
 * auto-refresh: on Node that starts a timer per client, which would leak.
 */
export const createAuthClient = () =>
  createClient(config.supabase.url, config.supabase.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
