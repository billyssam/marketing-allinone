'use server';

import { redirect } from 'next/navigation';
import { after } from 'next/server';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import { generateForStore } from '@/lib/generate';
import { resolvePlaceUrl, placeUrlMessage } from '@/lib/place-url';
import type { ChannelId } from '@shared/channels/registry';
import type { StoreOffering } from '@shared/content-engine/types';
import { CONTENT_CHANNELS, contentChannelsFor } from '@shared/channels/registry';
import { addDraftSelections, removeDraftSelections } from '@shared/channel-selection';
import { generationFailure } from '@shared/generation-error';
import { onboardingInput } from '@shared/store-input';
import { reserveOnboarding, GenerationReservationError } from '@shared/generation-reservation';

export interface OnboardingPayload {
  storeName: string;
  industryId: string;
  naverPlaceUrl?: string;
  address?: string;
  channels: ChannelId[];
  /** 판매 항목(메뉴·상품·시술) — 첫 글부터 실제 소재로 */
  offerings?: StoreOffering[];
}

export async function completeOnboarding(payload: OnboardingPayload): Promise<{ ok: boolean; error?: string }> {
  const checked = onboardingInput.safeParse(payload);
  if (!checked.success) return { ok: false, error: '매장 정보·판매 항목·가격을 확인해주세요. 이름은 80자, 항목은 40개까지 입력할 수 있어요.' };
  payload = { ...checked.data, channels: checked.data.channels as ChannelId[] };
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: '로그인이 필요합니다' };
  let release: () => Promise<void>;
  try { release = await reserveOnboarding(createServiceClient(), user.id); }
  catch (error) { return { ok: false, error: error instanceof GenerationReservationError ? error.message : '매장 설정 상태를 확인하지 못했어요.' }; }
  try {
  if (!payload?.storeName?.trim() || !payload.industryId) return { ok: false, error: '매장 이름과 업종을 먼저 입력해주세요.' };
  const { data: existing, error: existingError } = await supabase.from('stores')
    .select('id,onboarded_at').eq('owner_id', user.id).maybeSingle();
  if (existingError) return { ok: false, error: '매장 정보를 확인하지 못했어요. 다시 시도해주세요.' };
  if (existing?.onboarded_at) redirect('/dashboard');
  const selectedChannels = contentChannelsFor((payload.channels ?? []).filter((id) => CONTENT_CHANNELS.includes(id)));

  // 판매 항목 정제 → brand_tone.offerings (첫 글부터 실제 소재로)
  const offerings: StoreOffering[] = (payload.offerings ?? [])
    .map((o) => ({
      name: (o.name ?? '').trim(),
      price: typeof o.price === 'number' && Number.isFinite(o.price) && o.price >= 0 ? o.price : undefined,
    }))
    .filter((o) => o.name)
    .slice(0, 40);
  const brandTone = offerings.length ? { offerings } : {};

  // 플레이스 주소는 **저장 전에** 확인한다. 잘못 들어가면 크롤이 매일 조용히 실패하고
  // 사실 없는 글이 계속 나가는데, 사장님은 왜 메뉴·영업시간이 안 들어가는지 모른다.
  // 지도 앱 공유는 naver.me 단축 링크라 서버에서 펼쳐 실제 주소로 정규화한다.
  let placeUrl: string | null = null;
  if ((payload.naverPlaceUrl ?? '').trim()) {
    const checked = await resolvePlaceUrl(payload.naverPlaceUrl);
    if (!checked.ok) return { ok: false, error: placeUrlMessage(checked.reason as 'shortlink' | 'unknown') };
    placeUrl = checked.url;
  }

  const values = {
      owner_id: user.id,
      name: payload.storeName.trim(),
      industry_id: payload.industryId,
      naver_place_url: placeUrl,
      address: payload.address ?? null,
      brand_tone: brandTone,
      channel_blog_enabled: true,
      channel_instagram_enabled: selectedChannels.includes('instagram'),
    };
  const write = existing
    ? supabase.from('stores').update(values).eq('id', existing.id).eq('owner_id', user.id).is('onboarded_at', null)
    : supabase.from('stores').insert(values);
  const { data: store, error } = await write
    .select('id')
    .single();

  if (error || !store) return { ok: false, error: '매장 저장에 실패했습니다' };

  // A retry after a partial setup can carry a different selection. Reconcile only draft-only rows.
  if (existing) {
    const { data, error: previousError } = await supabase.from('channel_connections').select('channel_id')
      .eq('store_id', store.id).eq('status', 'pending')
      .is('access_token', null).is('refresh_token', null).is('external_id', null);
    if (previousError || !data) return { ok: false, error: '기존 채널을 확인하지 못했어요. 다시 시도해주세요.' };
    const stale = CONTENT_CHANNELS.filter(id => !selectedChannels.includes(id) && data.some(row => row.channel_id === id));
    if (stale.length && !await removeDraftSelections(supabase, store.id, stale)) {
      return { ok: false, error: '선택을 변경하지 못했어요. 채널을 다시 확인해주세요.' };
    }
  }
  if (!await addDraftSelections(supabase, store.id, selectedChannels)) {
    return { ok: false, error: '초안 채널을 저장하지 못했어요. 입력은 유지되니 다시 시도해주세요.' };
  }
  const { data: completed, error: completionError } = await supabase.from('stores')
    .update({ onboarded_at: new Date().toISOString() }).eq('id', store.id).eq('owner_id', user.id)
    .is('onboarded_at', null).select('id').single();
  if (completionError || completed?.id !== store.id) return { ok: false, error: '매장 설정을 마무리하지 못했어요. 다시 시도해주세요.' };

  // 웰컴 드래프트 — 응답 보낸 뒤 백그라운드에서 첫 초안 생성.
  // 신규 사장님이 다음날 아침 크론까지 기다리지 않고 대시보드에서 바로 첫 결과물을 봄.
  // (place_facts는 아직 없어 온보딩 입력만으로 생성 — 크롤 후 다음 글부터 사실 주입)
  if (process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY) {
    after(async () => {
      try {
        await generateForStore(
          createServiceClient(),
          {
            id: store.id,
            name: payload.storeName,
            industry_id: payload.industryId,
            naver_place_url: placeUrl,
            address: payload.address ?? null,
            brand_tone: brandTone,
          },
          {
            angle: '우리 매장을 처음 소개하는 따뜻한 첫 인사 글',
            targetLength: 'medium',
            // 온보딩에서 인스타를 켰으면 첫 초안부터 세트로 (데일리 크론과 동일 정책)
            channels: selectedChannels,
          },
        );
      } catch (e) {
        /**
         * 웰컴 드래프트 실패는 온보딩을 막지 않는다(다음날 크론이 만들어준다).
         * 하지만 **조용히 넘기면 안 된다** — 사장님은 가입 첫날 빈 화면을 보는데
         * 우리는 이유를 모른다. 실제로 그 상태를 보고도 원인을 못 짚었다(2026-09-09).
         * 콘솔은 아무도 안 본다(Vercel 로그를 뒤져야 한다) → DB에 남겨 화면·검증이 읽게 한다.
         */
        const failure = generationFailure(e);
        console.error('[onboarding] 웰컴 드래프트 생성 실패:', failure.status);
        try {
          await createServiceClient().from('activity_log').insert({
            owner_id: user.id,
            store_id: store.id,
            event: 'welcome_draft_failed',
            // 원인을 그대로 남긴다 — 429(쿼터)인지 404(모델 폐기)인지 파싱 실패인지가 갈린다
            detail: { message: failure.message, status: failure.status, at: new Date().toISOString() },
          });
        } catch {
          /* 기록 실패까지 온보딩을 막지는 않는다 */
        }
      }
    });
  }

  redirect('/dashboard');
  } finally { await release(); }
}
