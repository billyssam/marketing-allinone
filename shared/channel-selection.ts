import type { SupabaseClient } from '@supabase/supabase-js';
import { CONTENT_CHANNELS, type ChannelId } from './channels/registry';
import { KEY_CHANNELS, readinessOf } from './channels/readiness';

// A pending draft row and a provider login share a unique (store_id, channel_id).
// Never replace credentials or downgrade a verified connection on a selection retry.
export async function addDraftSelections(db: SupabaseClient, storeId: string, ids: ChannelId[]) {
  const selected = [...new Set(ids)];
  if (!selected.length || selected.some(id => !CONTENT_CHANNELS.includes(id))) return false;
  const { error } = await db.from('channel_connections').upsert(
    selected.map(channel_id => ({ store_id: storeId, channel_id, status: 'pending' })),
    { onConflict: 'store_id,channel_id', ignoreDuplicates: true },
  );
  if (error) return false;
  const { data, error: readError } = await db.from('channel_connections').select('channel_id')
    .eq('store_id', storeId).in('channel_id', selected);
  return !readError && !!data && selected.every(id => data.some(row => row.channel_id === id));
}

export async function removeDraftSelections(db: SupabaseClient, storeId: string, ids: ChannelId[]) {
  if (!ids.length || ids.some(id => id === 'naver_blog' || !CONTENT_CHANNELS.includes(id))) return false;
  // The filter must apply to the DELETE itself: a callback can race the switch.
  const { data, error } = await db.from('channel_connections').delete()
    .eq('store_id', storeId).in('channel_id', ids).eq('status', 'pending')
    .is('access_token', null).is('refresh_token', null).is('external_id', null).select('channel_id');
  return !error && !!data && ids.every(id => data.some(row => row.channel_id === id));
}

export function validateChannelKey(id: string, input: unknown, ready: string[]) {
  const spec = KEY_CHANNELS.find(c => c.id === id);
  if (!spec || readinessOf(spec.id, ready) !== 'needsKey' || !input || typeof input !== 'object' || Array.isArray(input)) return null;
  const values = input as Record<string, unknown>;
  if (Object.keys(values).length !== spec.fields.length) return null;
  const cleaned: Record<string, string> = {};
  for (const { key } of spec.fields) {
    const value = values[key];
    if (!Object.prototype.hasOwnProperty.call(values, key) || typeof value !== 'string'
      || !value.trim() || value.length > 2048 || /[\r\n\0]/.test(value)) return null;
    cleaned[key] = value.trim();
  }
  return cleaned;
}
