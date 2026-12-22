import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { channelIdOfPost } from '../../shared/channels/registry.js';
import { dailyOptions, dailyWindow } from './daily-operations.js';
import { ALREADY_ACCEPTED, UnconfirmedPush, sendWebPush, type PushSub } from './push.js';

const EVENT = 'morning_push';
type Store = { id: string; owner_id: string };

export function morningWindow(now = Date.now()) {
  const { start, end } = dailyWindow(now);
  // The exclusive KST day end is 15:00 UTC on the date we want to label.
  return { day: end.slice(0, 10), from: start, until: end };
}

export async function morningTargets(db: SupabaseClient, args: string[]) {
  // Never silently expand a misspelled dry run or a bad store filter into a live broadcast.
  const { storeId, force } = dailyOptions(args.filter((arg) => arg !== '--dry'));
  if (force) throw new Error('아침 알림은 강제 재발송할 수 없습니다.');
  let query = db.from('stores').select('id,name,owner_id', { count: 'exact' }).not('onboarded_at', 'is', null);
  if (storeId) query = query.eq('id', storeId);
  const { data, count, error } = await query;
  if (error || !data || data.length !== count ||
      (storeId && (data.length !== 1 || data[0]?.id !== storeId.toLowerCase()))) {
    throw new Error('알림 대상 매장 전체 조회 실패');
  }
  return { stores: data, dry: args.includes('--dry') };
}

type DailyRow = {
  channel: string; status: string; body_plain: string | null;
  metadata: { reviewRequired?: boolean } | null;
};

// Count stored channels, never add the generation selector's implicit blog.
// Conflicting rows for one channel must not invite the customer to re-post.
export function morningReadiness(rows: DailyRow[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const ready = new Set<string>();
  let held = 0;
  for (const row of rows) {
    if (!channelIdOfPost(row.channel)) throw new Error('초안 채널 확인 실패');
    if (seen.has(row.channel)) duplicates.add(row.channel);
    seen.add(row.channel);
    if (row.status !== 'draft') continue;
    if (!row.body_plain?.trim() || row.metadata?.reviewRequired) held++;
    else ready.add(row.channel);
  }
  for (const channel of duplicates) ready.delete(channel);
  return { ready: ready.size, held, duplicates: duplicates.size };
}

export async function morningDrafts(db: SupabaseClient, store: Store, window: ReturnType<typeof morningWindow>) {
  if (!store.id || !store.owner_id) throw new Error('매장 소유자 확인 실패');
  const { data, count, error } = await db.from('posts')
    .select('store_id,channel,status,body_plain,metadata,stores!inner(owner_id)', { count: 'exact' })
    .eq('store_id', store.id).eq('stores.owner_id', store.owner_id).not('stores.onboarded_at', 'is', null)
    .gte('created_at', window.from).lt('created_at', window.until)
    .in('status', ['draft', 'ready', 'sent_to_owner', 'published'])
    .contains('metadata', { auto: 'daily' });
  if (error || !data || data.length !== count || data.some(row => {
    const owner = row.stores as unknown as { owner_id?: string } | null;
    return row.store_id !== store.id || owner?.owner_id !== store.owner_id;
  })) throw new Error('알림 대상 초안 전체 조회 실패');
  return morningReadiness(data);
}

function deliveryId(day: string, store: string, endpoint: string) {
  const h = createHash('sha256').update(JSON.stringify([EVENT, day, store, endpoint])).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
}

// The activity_log primary key arbitrates concurrent attempts across job runners.
// A receipt means provider acceptance only. Never store endpoints, keys or message bodies.
// A timeout or lost commit response is ambiguous: surface it, never send a second copy blindly.
export function morningSender(
  db: SupabaseClient, store: Store, day: string,
  send: (sub: PushSub, body: string) => Promise<unknown> = sendWebPush,
) {
  return async (sub: PushSub, body: string) => {
    const id = deliveryId(day, store.id, sub.endpoint);
    const attempt = randomUUID();
    try {
      const claim = await db.from('activity_log').insert({
        id, owner_id: store.owner_id, store_id: store.id, event: EVENT,
        detail: { day, attempt, state: 'sending' },
      }).select('id').maybeSingle();
      if (claim.error?.code === '23505') {
        const { data, error: lookup } = await db.from('activity_log').select('detail')
          .eq('id', id).eq('store_id', store.id).eq('owner_id', store.owner_id).eq('event', EVENT).maybeSingle();
        if (lookup || data?.detail?.day !== day) throw new UnconfirmedPush('ambiguous');
        if (data.detail.state === 'accepted') return ALREADY_ACCEPTED;
        throw new UnconfirmedPush(data.detail.state === 'sending' ? 'pending' : 'ambiguous');
      }
      if (claim.error || claim.data?.id !== id) throw new UnconfirmedPush('ambiguous');
    } catch (error) {
      // A database 404/410 is not a push-service rejection and must not delete a valid subscription.
      if (error instanceof UnconfirmedPush) throw error;
      throw new UnconfirmedPush('ambiguous');
    }

    // A receipt is mutable only for this attempt, while still sending, and for this exact owner/store.
    const receipt = async (state: 'accepted' | 'unknown' | 'release') => {
      try {
        const table = db.from('activity_log');
        const query = state === 'release' ? table.delete() : table.update({ detail: { day, attempt, state } });
        const result = await query.eq('id', id).eq('event', EVENT)
          .eq('store_id', store.id).eq('owner_id', store.owner_id)
          .eq('detail->>attempt', attempt).eq('detail->>state', 'sending').select('id').maybeSingle();
        if (result.error || result.data?.id !== id) throw new UnconfirmedPush('ambiguous');
      } catch {
        throw new UnconfirmedPush('ambiguous');
      }
    };
    try {
      await send(sub, body);
    } catch (cause) {
      const status = (cause as { statusCode?: number } | null)?.statusCode;
      if (status && ((status >= 400 && status < 500 && status !== 408) || status === 503)) {
        await receipt('release');
        throw cause; // pushToOwner performs expiry cleanup only on explicit 404/410 rejection.
      }
      await receipt('unknown');
      throw new UnconfirmedPush('ambiguous');
    }
    await receipt('accepted');
  };
}
