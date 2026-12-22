'use server';

import { createClient } from '@/lib/supabase/server';
import { pushEndpointState, type BrowserPushDevice, type PushStatus } from '@shared/push-state';
import {
  MAX_PUSH_DEVICES, matchesPushPublicKey, parsePushSubscription,
  selectPushSubscriptions, verifiedPushList,
} from '@shared/push-subscription';

export type PushSub = BrowserPushDevice;

type Result = { ok: boolean; error?: string };
const changed = { ok: false, error: '계정 또는 알림 설정이 바뀌었어요. 새로고침 후 다시 확인해주세요.' };

function completeList(raw: unknown) {
  const { subscriptions, rejected } = selectPushSubscriptions(raw);
  // Selection deduplicates for delivery. Never silently discard conflicting records during an edit.
  if (rejected || (raw != null && (!Array.isArray(raw) || raw.length !== subscriptions.length))) return null;
  return subscriptions;
}

/** Compare on the server. Never return other devices' endpoints, keys or auth secrets. */
export async function devicePushStatus(sub: PushSub | null): Promise<PushStatus> {
  const valid = parsePushSubscription(sub);
  if (sub && !valid) return { ok: false };
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) return { ok: false };
  const subscriptions = completeList(user.user_metadata?.push_subs);
  if (!subscriptions) return { ok: false };
  const state = valid && pushEndpointState(subscriptions, valid);
  if (state === 'conflict') return { ok: false };
  return {
    ok: true,
    ownerId: user.id,
    saved: state === 'saved',
    currentKey: matchesPushPublicKey(sub?.applicationKey, process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY),
  };
}

async function changeDevice(sub: PushSub, ownerId: string, remove: boolean): Promise<Result> {
  const valid = parsePushSubscription(sub);
  if (!valid) return { ok: false, error: '구독 정보가 올바르지 않아요.' };
  if (!remove && !matchesPushPublicKey(sub.applicationKey, process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY)) {
    return { ok: false, error: '알림 연결 키가 바뀌었어요. 새로고침 후 다시 켜주세요.' };
  }
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user || user.id !== ownerId) return changed;

  const subscriptions = completeList(user.user_metadata?.push_subs);
  if (!subscriptions) return changed;
  const state = pushEndpointState(subscriptions, valid);
  if (state === 'conflict') return changed;
  if (remove && state === 'missing') {
    // A retry after a lost response must still see a complete saved device list.
    return verifiedPushList(user, ownerId, subscriptions) ? { ok: true } : changed;
  }
  const others = subscriptions.filter((s) => s.endpoint !== valid.endpoint);
  if (!remove && others.length >= MAX_PUSH_DEVICES) {
    return { ok: false, error: `최대 ${MAX_PUSH_DEVICES}대까지 등록할 수 있어요. 다른 기기의 알림을 먼저 꺼주세요.` };
  }
  const next = remove ? others : [valid, ...others];
  const update = await supabase.auth.updateUser({ data: { push_subs: next } });
  if (update.error || update.data.user?.id !== ownerId) return changed;

  const read = await supabase.auth.getUser();
  if (read.error || !verifiedPushList(read.data.user, ownerId, next)) return changed;
  return { ok: true };
}

export async function savePushSubscription(sub: PushSub, ownerId: string): Promise<Result> {
  return changeDevice(sub, ownerId, false);
}

export async function removePushSubscription(sub: PushSub, ownerId: string): Promise<Result> {
  return changeDevice(sub, ownerId, true);
}
