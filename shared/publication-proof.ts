import type { SupabaseClient } from '@supabase/supabase-js';

const HOSTS: Record<string, string[]> = {
  blog: ['blog.naver.com'], naver_place: ['naver.com'], instagram: ['instagram.com'],
  facebook: ['facebook.com'], threads: ['threads.net', 'threads.com'],
  google_gbp: ['google.com', 'maps.app.goo.gl'], danggeun: ['daangn.com', 'karrotmarket.com'],
  naver_band: ['band.us'], kakao_channel: ['kakao.com'],
};

/** Evidence must point to this channel, never to a script or unrelated host. */
export function publicationUrl(raw: unknown, channel: string): string | null {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
    if (!(HOSTS[channel] ?? []).some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) return null;
    url.hash = '';
    return url.toString();
  } catch { return null; }
}

export function canConfirmPublication(status: string): boolean {
  return ['draft', 'ready', 'sent_to_owner'].includes(status);
}

/** 검토 대상으로 저장한 실패 건은 수정만 허용한다. */
export function prepareMode(status: string, reviewRequired: unknown): 'copy' | 'review' | 'blocked' {
  if (status === 'failed' && reviewRequired === true) return 'review';
  if (status === 'sent_to_owner' && reviewRequired) return 'blocked';
  if (!canConfirmPublication(status)) return 'blocked';
  return reviewRequired ? 'review' : 'copy';
}

export function validPostVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    && Number.isFinite(Date.parse(value));
}

export const POST_CONFLICT = '글이 변경되었어요. 목록에서 최신 내용을 확인해주세요.';

export function undoPublication(metadata: Record<string, unknown> | null) {
  const clean = { ...metadata };
  delete clean.publicationProof;
  return { status: 'draft', published_at: null, external_url: null, metadata: clean };
}

/** 화면에서 읽은 버전과 서버 조회 결과를 먼저 비교한 뒤, 갱신 시에도 같은 조건을 건다.
 * PostgreSQL의 마이크로초 정보를 잃지 않도록 비교와 반환은 원문 그대로 처리한다. */
export async function writePostVersion(
  db: SupabaseClient,
  id: string,
  current: { status: string; updated_at: string },
  expected: unknown,
  changes: Record<string, unknown>,
) {
  const conflict = { ok: false, conflict: true, error: POST_CONFLICT } as const;
  if (!validPostVersion(expected) || expected !== current.updated_at) return conflict;
  const updated_at = new Date(Math.max(Date.now(), Date.parse(expected) + 1)).toISOString();
  const { data, error } = await db.from('posts')
    .update({ ...changes, updated_at })
    .eq('id', id)
    .eq('status', current.status)
    .eq('updated_at', expected)
    .select('id,updated_at')
    .maybeSingle();
  if (error) return { ok: false, conflict: false, error: '저장 결과를 확인할 수 없어요. 목록에서 확인해주세요.' } as const;
  if (!data || !validPostVersion(data.updated_at) || data.updated_at === expected) return conflict;
  return { ok: true, updatedAt: data.updated_at } as const;
}
