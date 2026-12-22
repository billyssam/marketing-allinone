import type { SupabaseClient } from '@supabase/supabase-js';
import { oauthConfigOf } from './oauth-config';

interface ConnectionWrite {
  store_id: string;
  channel_id: string;
  status: string;
  external_id: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: string;
  metadata: Record<string, unknown>;
}

/** Return only non-secret identity and expiry data. An empty result is not a successful link. */
export async function saveVerifiedConnection(db: SupabaseClient, row: ConnectionWrite) {
  if (row.status !== 'connected' || !oauthConfigOf(row.channel_id) || !row.store_id || !row.external_id
    || !row.access_token || row.metadata.identityVerified !== true || !(Date.parse(row.expires_at) > Date.now())) return false;
  const { data, error } = await db.from('channel_connections')
    .upsert(row, { onConflict: 'store_id,channel_id' })
    .select('store_id,channel_id,status,external_id,expires_at').single();
  return !error && data?.store_id === row.store_id && data.channel_id === row.channel_id
    && data.status === row.status && data.external_id === row.external_id
    && Date.parse(data.expires_at) === Date.parse(row.expires_at);
}
