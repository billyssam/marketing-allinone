import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { saveVerifiedConnection } from './save-connection';

type Connection = Parameters<typeof saveVerifiedConnection>[1];
const validId = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,30}$/.test(v);

/**
 * A provider callback can arrive while /me is in flight. Reserve a pending link
 * without storing tokens, revalidate and promote only that exact reservation.
 * Existing links stay usable until the replacement is verified.
 */
export async function saveMetaConnection(db: SupabaseClient, row: Connection, recheck: () => Promise<boolean>) {
  const { metaAppId: app, metaAppUserId: subject, connectedAt: since, tokenIssuedAt: issued } = row.metadata;
  if (!['facebook', 'instagram', 'threads'].includes(row.channel_id)
    || !validId(app) || !validId(subject) || !validId(row.external_id) || !row.store_id
    || row.status !== 'connected' || row.metadata.identityVerified !== true
    || (row.channel_id === 'threads' && row.external_id !== subject)
    || !row.access_token || !(Date.parse(row.expires_at) > Date.now())
    || typeof issued !== 'number' || !Number.isSafeInteger(issued) || issued < 1 || issued > Date.now()
    || new Date(issued).toISOString() !== since) return false;

  const table = () => db.from('channel_connections');
  const store = row.store_id, channel = row.channel_id;
  const marker = randomUUID();
  const hold = { grantAttempt: marker, metaAppId: app, metaAppUserId: subject, connectedAt: since };
  let reservation: string | undefined, inserted = false;
  try {
    // A first-time OAuth connection may have no draft selection yet.
    const current = await table().select('id,status,metadata,external_id')
      .eq('store_id', store).eq('channel_id', channel).maybeSingle();
    if (current.error) return false;
    let old = current.data;
    const oldTime = old?.metadata?.connectedAt;
    if (!old) {
      // INSERT rather than upsert so a concurrent selection wins.
      const held = await table().insert({ store_id: store, channel_id: channel, status: 'pending', metadata: hold })
        .select('id,status,external_id,metadata').single();
      if (held.error || !held.data?.id || held.data.status !== 'pending' ||
          held.data.metadata?.grantAttempt !== marker) return false;
      old = held.data;
      reservation = old.id;
      inserted = true;
    } else if (old.id && old.status === 'pending') {
      const held = await table().update({ metadata: hold })
        .eq('id', old.id).eq('store_id', store).eq('channel_id', channel)
        .eq('status', 'pending').is('external_id', null).is('access_token', null).is('refresh_token', null)
        .or('metadata->>connectedAt.is.null,metadata->>connectedAt.lt.' + since)
        .or('metadata->>disconnectedAt.is.null,metadata->>disconnectedAt.lt.' + since)
        .select('id').maybeSingle();
      if (held.error || held.data?.id !== old.id) return false;
      reservation = old.id;
    } else if (!old.id || old.status !== 'connected' || old.metadata?.metaAppId !== app
        || old.metadata?.metaAppUserId !== subject || typeof oldTime !== 'string'
        || !(Date.parse(oldTime) < issued)) return false;

    if (!old || !await recheck() || !(Date.parse(row.expires_at) > Date.now())) return false;
    const { store_id: _store, channel_id: _channel, ...changes } = row;
    let commit = table().update(changes).eq('id', old.id).eq('store_id', store).eq('channel_id', channel)
      .eq('status', old.status).eq('metadata->>metaAppId', app).eq('metadata->>metaAppUserId', subject);
    commit = reservation ? commit.eq('metadata->>grantAttempt', marker)
      : commit.eq('metadata->>connectedAt', oldTime).eq('external_id', old.external_id);
    const { data, error } = await commit.select('id,store_id,channel_id,status,external_id,expires_at').maybeSingle();
    if (error || !data || data.id !== old.id || data.store_id !== store || data.channel_id !== channel
      || data.status !== 'connected' || data.external_id !== row.external_id
      || Date.parse(data.expires_at) !== Date.parse(row.expires_at)) return false;
    reservation = undefined;
    return true;
  } catch { return false; }
  finally {
    if (reservation) {
      // A new selection or a withdrawal takes precedence over this failed attempt.
      const cleanup = inserted ? table().delete() : table().update({ metadata: {} });
      await cleanup.eq('id', reservation).eq('store_id', store)
        .eq('channel_id', channel).eq('status', 'pending').eq('metadata->>grantAttempt', marker)
        .then(() => {}, () => {});
    }
  }
}
