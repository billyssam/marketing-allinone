/**
 * 웹 푸시 발송 공용 모듈 — 아침 알림·부정 리뷰 경보가 같은 경로를 쓴다.
 *
 * 왜 공용인가: 발송 규칙(만료 구독 정리·기기 다중 등록)이 두 벌이 되면
 * 한쪽만 고쳐지고 다른 쪽은 조용히 낡는다. 구독은 `user_metadata.push_subs`에 산다.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import webpush from 'web-push';
import { selectPushSubscriptions, validVapidKeyPair } from '../../shared/push-subscription.js';

export interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushPayload {
  title: string;
  body: string;
  /** 같은 태그면 알림이 쌓이지 않고 갱신된다 */
  tag?: string;
  url?: string;
}

/** VAPID 설정 — 키가 없으면 false(호출부가 조용히 건너뛰되 로그는 남긴다) */
export function configurePush(): boolean {
  const pub = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv || !validVapidKeyPair(pub, priv)) return false;
  webpush.setVapidDetails(process.env.VAPID_SUBJECT ?? 'mailto:noreply@example.com', pub, priv);
  return true;
}

export interface PushResult {
  sent: number;
  gone: number;
  failed: number;
  alreadyAccepted?: number;
  /** Subsets of failed. Never count a pending or ambiguous delivery as accepted. */
  pending?: number;
  ambiguous?: number;
}

export class UnconfirmedPush extends Error {
  constructor(public outcome: 'pending' | 'ambiguous') {
    super(outcome === 'pending' ? '처리 중인 알림이 있습니다.' : '푸시 접수 여부 확인이 필요합니다.');
  }
}

export const ALREADY_ACCEPTED = Symbol('already accepted by push service');
export const sendWebPush = (sub: PushSub, body: string) =>
  webpush.sendNotification(sub as webpush.PushSubscription, body, { timeout: 10_000 });

/**
 * 매장 주인의 모든 기기로 보낸다.
 * 404/410(구독 만료)은 **지워둔다** — 안 지우면 매일 실패로 쌓여 진짜 실패가 묻힌다.
 */
export async function pushToOwner(
  supabase: SupabaseClient,
  ownerId: string,
  payload: PushPayload,
  send: (sub: PushSub, body: string) => Promise<unknown> = sendWebPush,
): Promise<PushResult> {
  const out: PushResult = { sent: 0, gone: 0, failed: 0 };
  if (!ownerId?.trim()) throw new Error('알림 소유자 확인 실패');
  const { data: userRes, error: readError } = await supabase.auth.admin.getUserById(ownerId);
  if (readError || userRes?.user?.id !== ownerId) throw new Error('알림 구독 조회 실패');
  const meta = userRes?.user?.user_metadata ?? {};
  const selection = selectPushSubscriptions(meta.push_subs);
  const subs = selection.subscriptions;
  out.failed += selection.rejected;
  if (!subs.length) return out;

  const body = JSON.stringify(payload);
  const expired = new Map<string, PushSub['keys']>();
  for (const sub of subs) {
    try {
      if (await send(sub, body) === ALREADY_ACCEPTED) {
        out.alreadyAccepted = (out.alreadyAccepted ?? 0) + 1;
      } else out.sent++;
    } catch (e) {
      if (e instanceof UnconfirmedPush) {
        out[e.outcome] = (out[e.outcome] ?? 0) + 1;
        out.failed++;
        continue;
      }
      const status = (e as { statusCode?: number } | null)?.statusCode;
      if (status === 404 || status === 410) {
        expired.set(sub.endpoint, sub.keys);
        out.gone++;
      } else {
        out.failed++;
      }
    }
  }
  if (expired.size) {
    // 한 기기씩 옛 배열로 저장하면 앞서 지운 만료 기기가 되살아난다.
    // 발송 중 새로 등록한 기기도 보존하기 위해 최신 metadata를 읽고 한 번에 정리한다.
    const { data: current, error } = await supabase.auth.admin.getUserById(ownerId);
    if (error || current?.user?.id !== ownerId) throw new Error('만료 구독 조회 실패');
    const latestMeta = current.user.user_metadata ?? {};
    // A user can re-subscribe while the push is in flight with the same endpoint and fresh keys.
    const latest = selectPushSubscriptions(latestMeta.push_subs);
    if (latest.rejected) throw new Error('만료 구독 정리 전 최신 기기 목록 확인 실패');
    const latestSubs = latest.subscriptions.filter(({ endpoint, keys }) => {
      const stale = expired.get(endpoint);
      return !stale || stale.auth !== keys.auth || stale.p256dh !== keys.p256dh;
    });
    if (latestSubs.length === latest.subscriptions.length) return out;
    const { data: updated, error: updateError } = await supabase.auth.admin.updateUserById(ownerId, {
      user_metadata: { ...latestMeta, push_subs: latestSubs },
    });
    if (updateError || updated?.user?.id !== ownerId) throw new Error('만료 구독 정리 실패');
  }
  return out;
}

/** 서비스롤 클라이언트 — 크론 스크립트 공용 */
export function serviceClient(): SupabaseClient {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });
}
