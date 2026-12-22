import Link from 'next/link';
import { redirect } from 'next/navigation';
import { createClient, isSupabaseConfigured } from '@/lib/supabase/server';
import { ChannelCenter, type ChannelRow } from '@/components/channel-center';
import { resolveBusinessType, recommendedChannelsFor } from '@shared/business/taxonomy';
import { CHANNELS, CHANNEL_TO_POST } from '@shared/channels/registry';
import { readinessOf } from '@shared/channels/readiness';
import { NOT_LIVE_FILTER } from '@shared/posts/status';
import { operatorReadyIntegrations } from '@/lib/operator-ready';
import { socialConnectionUsable } from '@shared/channels/social-oauth';

export const metadata = { title: '채널 연결' };

export default async function ChannelsPage() {
  const user = isSupabaseConfigured ? (await (await createClient()).auth.getUser()).data.user : null;

  if (!user) {
    return (
      <main className="mx-auto max-w-6xl px-6 py-20">
        <div className="panel rounded-[var(--radius-lg)] p-10 text-center">
          <h1 className="h2">로그인이 필요합니다</h1>
          <p className="mt-2 text-[14px] text-[var(--color-fg-2)]">사장님 계정으로 로그인하면 채널 연결 센터가 열립니다.</p>
          <Link href="/login" className="btn-primary mt-6 inline-block rounded-full px-5 py-2.5 text-[14px] font-medium">로그인</Link>
        </div>
      </main>
    );
  }

  const supabase = await createClient();
  const { data: store, error: storeError } = await supabase.from('stores').select('id, name, industry_id').eq('owner_id', user.id).maybeSingle();
  if (storeError) throw new Error('매장 정보를 확인하지 못했어요. 잠시 뒤 다시 시도해주세요.');
  if (!store) redirect('/onboarding');

  /**
   * 채널마다 **실제 실적**을 붙인다.
   *
   * 왜: "연결됨"이라고 적어 두고 그 채널로 나간 글이 0건이면 그건 거짓말이다.
   * 이 프로젝트는 그걸로 여러 번 데었다(구현 0인 채널 15개가 "완전 자동"으로 떠 있었다).
   * 표시와 실제를 **같은 줄에** 놓으면 거짓말이 불가능해진다.
   */
  const [connsRes, postsRes] = await Promise.all([
    supabase.from('channel_connections').select('channel_id, status, access_token, external_id, expires_at').eq('store_id', store.id),
    supabase.from('posts').select('channel, published_at', { count: 'exact' }).eq('store_id', store.id).not('status', 'in', NOT_LIVE_FILTER).limit(2000),
  ]);

  if (connsRes.error || !connsRes.data) throw new Error('채널 설정을 확인하지 못했어요. 잠시 뒤 다시 시도해주세요.');
  const statsComplete = !postsRes.error && !!postsRes.data && postsRes.count === postsRes.data.length;
  const made = new Map<string, number>();
  const posted = new Map<string, number>();
  for (const p of postsRes.data ?? []) {
    const ch = p.channel as string;
    made.set(ch, (made.get(ch) ?? 0) + 1);
    if (p.published_at) posted.set(ch, (posted.get(ch) ?? 0) + 1);
  }

  /**
   * **우리가 준비를 끝낸 연동**만 고객에게 버튼으로 보인다.
   * 판단은 서버 전용 모듈에서 — 화면 파일에 환경변수 이름을 두지 않는다.
   */
  const operatorReady = operatorReadyIntegrations();

  const conns = new Map((connsRes.data ?? []).map((c) => [c.channel_id as string, c]));
  const rows: ChannelRow[] = CHANNELS.map((c) => {
    const postCh = CHANNEL_TO_POST[c.id];
    const conn = conns.get(c.id);
    const readiness = readinessOf(c.id, operatorReady);
    return {
      id: c.id,
      name: c.name,
      color: c.color,
      readiness,
      selected: Boolean(postCh && (conn || c.id === 'naver_blog')),
      connected: readiness === 'needsKey'
        ? Boolean(conn?.status === 'connected' && conn?.access_token)
        : readiness === 'oauth' && Boolean(conn && socialConnectionUsable(conn)),
      hasKey: Boolean(conn?.access_token),
      canRenew: c.id === 'google_business' && conn?.status === 'connected' && !!conn.external_id && !!conn.expires_at,
      made: statsComplete ? (made.get(postCh ?? '') ?? 0) : null,
      posted: statsComplete ? (posted.get(postCh ?? '') ?? 0) : null,
      writesContent: Boolean(postCh),
    };
  });

  const biz = resolveBusinessType(store.industry_id as string | null);
  const recommended = recommendedChannelsFor(biz) as string[];

  return <ChannelCenter storeName={store.name} rows={rows} recommended={recommended} bizLabel={biz.label} />;
}
