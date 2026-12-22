import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CHANNEL_TO_POST, contentChannelsFor, type ChannelId } from '../../shared/channels/registry.js';
import { generationFailure } from '../../shared/generation-error.js';

const DAY = 86_400_000;
const KST = 9 * 3_600_000;

/** The generation and verification jobs must agree on both ends of the KST day. */
export function dailyWindow(now = Date.now()) {
  const start = Math.floor((now + KST) / DAY) * DAY - KST;
  return {
    start: new Date(start).toISOString(),
    end: new Date(start + DAY).toISOString(),
    stale: new Date(now - 14 * DAY).toISOString(),
  };
}
type Window = ReturnType<typeof dailyWindow>;

// Never print raw CLI arguments, database errors or upstream response bodies in Actions logs.
class DailyError extends Error {}
export function dailyFailure(error: unknown) {
  if (error instanceof DailyError) return error.message;
  return generationFailure(error).status === 429 ? '생성 요청 한도 도달' : '데일리 작업 실패';
}

export function dailyOptions(args: string[]) {
  let storeId: string | undefined;
  for (const arg of args) {
    if (arg === '--force') continue;
    if (storeId || !/^--store=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(arg)) {
      throw new DailyError('실행 옵션 오류. --store=<uuid>와 --force만 사용할 수 있습니다.');
    }
    storeId = arg.slice('--store='.length);
  }
  return { storeId, force: args.includes('--force') };
}

export async function dailyStores(db: SupabaseClient, options: { storeId?: string; before?: string }) {
  let query = db.from('stores')
    .select('id,name,industry_id,naver_place_url,naver_blog_url,address,brand_tone,onboarded_at', { count: 'exact' })
    .not('onboarded_at', 'is', null);
  if (options.storeId) query = query.eq('id', options.storeId);
  if (options.before) query = query.lt('onboarded_at', options.before);
  const { data, count, error } = await query;
  if (error || !data || data.length !== count) throw new DailyError('대상 매장 전체 조회 실패');
  if (options.storeId && data.length !== 1) throw new DailyError('지정한 매장이 없거나 온보딩 미완료');
  return data;
}

type DailyPost = {
  id: string; channel: string; status: string; updated_at: string | null;
  title: string | null; body_plain: string | null;
  metadata: { reviewRequired?: boolean; titleStyle?: string } | null;
};

/** A missing channel can be retried. A held or published draft must never trigger a second generation. */
export function dailyPlan(connected: string[], posts: DailyPost[], force = false) {
  const expected = contentChannelsFor(connected);
  const current = posts.filter((post) => ['draft', 'ready', 'sent_to_owner', 'published'].includes(post.status)
    || (post.status === 'failed' && post.metadata?.reviewRequired === true));
  const missing: ChannelId[] = [];
  const duplicates: ChannelId[] = [];
  const generate: ChannelId[] = [];
  const replace: DailyPost[] = [];
  for (const channel of expected) {
    const rows = current.filter((post) => post.channel === CHANNEL_TO_POST[channel]);
    if (rows.length > 1) duplicates.push(channel);
    if (!rows.length) {
      missing.push(channel);
      generate.push(channel);
    } else if (force && rows.length === 1 && rows[0].status === 'draft' && !rows[0].metadata?.reviewRequired) {
      generate.push(channel);
      replace.push(rows[0]);
    }
  }
  const held = current.filter((post) => post.metadata?.reviewRequired || !post.body_plain?.trim());
  return { history: posts, current, missing, duplicates, held, generate, replace };
}

export async function readDailyPlan(db: SupabaseClient, storeId: string, window: Window, force = false) {
  const [connections, posts] = await Promise.all([
    db.from('channel_connections').select('channel_id', { count: 'exact' }).eq('store_id', storeId),
    db.from('posts').select('id,channel,status,title,body_plain,metadata,updated_at', { count: 'exact' })
      .eq('store_id', storeId).gte('created_at', window.start).lt('created_at', window.end)
      .contains('metadata', { auto: 'daily' }),
  ]);
  if (connections.error || !connections.data || connections.data.length !== connections.count) {
    throw new DailyError('선택 채널 조회 실패');
  }
  if (posts.error || !posts.data || posts.data.length !== posts.count) throw new DailyError('기존 데일리 초안 조회 실패');
  return dailyPlan(connections.data.map((row) => row.channel_id), posts.data, force);
}

/** Only touch this onboarded store, and only after a complete set exists. */
export async function archiveStaleDrafts(db: SupabaseClient, storeId: string, window: Window) {
  const drafts = () => db.from('posts').update({ status: 'archived' }).eq('store_id', storeId).eq('status', 'draft');
  const daily = await drafts().contains('metadata', { auto: 'daily' }).lt('created_at', window.start);
  if (daily.error) throw new DailyError('지난 자동 초안 보관 실패');
  const old = await drafts().lt('created_at', window.stale);
  if (old.error) throw new DailyError('오래된 초안 보관 실패');
}

type DraftRow = {
  store_id: string; channel: string; status: 'draft'; body_plain: string | null;
  metadata: { auto: string; reviewRequired: boolean };
};

/** Same snapshot + channel = same primary key, even if a local run overlaps Actions.
 * A later force/repair run sees a different history and gets a new id. */
function dailyPostId(day: string, row: DraftRow, history: DailyPost[]) {
  const previous = history.filter((post) => post.channel === row.channel).map((post) => post.id).sort();
  const hash = createHash('sha256').update(JSON.stringify(['daily-v1', row.store_id, day, row.channel, previous])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export async function saveDailyDrafts(
  db: SupabaseClient, storeId: string, window: Window, plan: ReturnType<typeof dailyPlan>, rows: DraftRow[],
) {
  const expected = plan.generate.map((id) => CHANNEL_TO_POST[id]);
  const complete = (items: { channel: string }[]) =>
    items.length === expected.length && expected.every((channel) => items.some((row) => row.channel === channel));
  if (!rows.length || !complete(rows) || plan.duplicates.length || rows.some((row) =>
    row.store_id !== storeId || row.status !== 'draft' || row.metadata.auto !== 'daily' || !row.body_plain?.trim())) {
    throw new DailyError('생성된 초안의 매장·채널·본문 확인 실패');
  }
  if (plan.replace.length && rows.some((row) => row.metadata.reviewRequired)) {
    throw new DailyError('재생성한 초안에 검토가 필요해 기존 글을 유지했습니다.');
  }
  // A lost INSERT response is ambiguous. No per-row retry or archival on an uncertain result.
  const batch = rows.map((row) => ({ ...row, id: dailyPostId(window.start, row, plan.history) }));
  const { data, error } = await db.from('posts').insert(batch).select('id,channel');
  if (error || !data || !complete(data) || batch.some((row) =>
    !data.some((saved) => saved.id === row.id && saved.channel === row.channel))) {
    throw new DailyError('초안 일괄 저장 확인 실패');
  }
  for (const previous of plan.replace) {
    let query = db.from('posts').update({ status: 'archived' })
      .eq('id', previous.id).eq('store_id', storeId).eq('status', 'draft')
      .gte('created_at', window.start).lt('created_at', window.end).contains('metadata', { auto: 'daily' });
    query = previous.updated_at === null ? query.is('updated_at', null) : query.eq('updated_at', previous.updated_at);
    const result = await query.select('id').maybeSingle();
    if (result.error || !result.data) throw new DailyError('새 초안 저장 후 이전 글 보관 미확인. 중복 상태 점검 필요');
  }
  await archiveStaleDrafts(db, storeId, window);
  return data;
}

export async function withDailyRetry<T>(
  label: string, generate: () => Promise<T>,
  pause: (ms: number) => Promise<void>, masked: boolean,
) {
  for (let attempt = 0; ; attempt++) {
    const warn = console.warn;
    try {
      // This CLI runs one generation at a time. Some engine warnings include addresses and provider errors.
      if (masked) console.warn = () => warn('[데일리] 생성 경고. 공개 로그에서 세부 정보 생략');
      return await generate();
    } catch (error) {
      if (generationFailure(error).status !== 429 || attempt >= 2) throw error;
    } finally {
      if (masked) console.warn = warn;
    }
    console.log(`[${label}] 요청 한도 도달. 65초 대기 후 재시도 ${attempt + 1}/2`);
    await pause(65_000);
  }
}
