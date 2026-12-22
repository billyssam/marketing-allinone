/**
 * KST 기준 온보딩이 끝난 매장의 선택 채널만 처리한다.
 * 기본 실행은 이미 준비된 채널을 재생성하지 않는다.
 *
 * 사용법:
 *   npx tsx src/generate-daily.ts            # 전 매장, 오늘 누락된 채널만 생성
 *   npx tsx src/generate-daily.ts --force    # 기존 draft도 재생성, 게시·전송·준비된 글 보존
 *   npx tsx src/generate-daily.ts --store=<uuid>
 *
 * env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GOOGLE_GENERATIVE_AI_API_KEY
 *      (선택) TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID — 생성 결과 알림
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { generateChannelDrafts } from '../../shared/content-engine/orchestrator.js';
import { placeFromBrandTone } from '../../shared/content-engine/place-facts.js';
import { resolveOfferings } from '../../shared/content-engine/offerings.js';
import { CHANNEL_TO_POST } from '../../shared/channels/registry.js';
import { generationFailure } from '../../shared/generation-error.js';
import { GenerationReservationError, withDailyGenerationLease } from '../../shared/generation-reservation.js';
import {
  archiveStaleDrafts, dailyFailure, dailyOptions, dailyStores, dailyWindow, readDailyPlan,
  saveDailyDrafts, withDailyRetry,
} from './daily-operations.js';
import { resolveBusinessType } from '../../shared/business/taxonomy.js';
import { dailyDirective, repeatedTitleWords, titleDirective, recentFirstWords } from '../../shared/content-engine/angles.js';
import { seasonalContext } from '../../shared/content-engine/seasonal.js';
import { checkPosts, criticalOf } from '../../shared/content-engine/quality.js';
import { safeDraftHtml } from '../../shared/safe-html.js';
import { storeLabel, isMasked } from './mask.js';
import type { DraftInput, IndustryId, BrandTone } from '../../shared/content-engine/types.js';

loadEnv({ path: resolve(process.cwd(), '../web/.env.local'), quiet: true });
loadEnv({ quiet: true });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function sendTelegram(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  }).catch(() => null);
  if (!response?.ok || (await response.json().catch(() => null))?.ok !== true) {
    console.warn('운영 요약 알림 접수를 확인하지 못했습니다.');
    process.exitCode = 1;
  }
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error('❌ SUPABASE URL/SERVICE_ROLE_KEY 필요');
    process.exit(1);
  }
  if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY && !process.env.GEMINI_API_KEY) {
    console.error('❌ GOOGLE_GENERATIVE_AI_API_KEY 필요');
    process.exit(1);
  }
  const supabase = createClient(url, key, { auth: { persistSession: false } });

  const { storeId, force } = dailyOptions(process.argv.slice(2));
  const stores = await dailyStores(supabase, { storeId });
  if (!stores?.length) {
    console.log('온보딩된 매장 없음. 종료.');
    return;
  }
  const window = dailyWindow();
  console.log(`📋 대상 매장 ${stores.length}곳 (오늘 KST 시작: ${window.start})`);

  let made = 0, skipped = 0, failed = 0, degraded = 0, blocked = 0, salvaged = 0;
  for (const s of stores) {
    const processStore = async () => {
      const plan = await readDailyPlan(supabase, s.id, window, force);
      if (plan.duplicates.length) {
        console.error(`[${storeLabel(s)}] 같은 날 같은 채널의 초안이 중복돼 재생성을 중단합니다.`);
        failed++;
        return false;
      }
      const channels = plan.generate;
      if (!channels.length) {
        await archiveStaleDrafts(supabase, s.id, window);
        console.log(`[${storeLabel(s)}] 오늘 선택 채널 모두 생성됨 → 스킵`);
        skipped++;
        return false;
      }

      // 오늘의 방향 = 각도 로테이션 + 시점 + 중심 소재 로테이션(모두 반복 방지)
      const offering = resolveBusinessType(s.industry_id).offering;
      const offeringNames = resolveOfferings(s.brand_tone, placeFromBrandTone(s.brand_tone)).map((o) => o.name);
      const daily = dailyDirective(offering, s.id, Date.now(), offeringNames);
      const { angle, length: angleLength } = daily;
      // 조회 실패를 빈 이력으로 처리해 비용을 쓰지 않는다.
      const { data: recent, error: recentError } = await supabase
        .from('posts')
        .select('title')
        .eq('store_id', s.id)
        .eq('channel', 'blog')
        .not('title', 'is', null)
        .order('created_at', { ascending: false })
        // 5건만 보면 그 창을 벗어난 장기 반복을 못 잡는다
        // (실측: 30건 중 '따뜻한' 11회 — 5건 창에서는 매번 "처음 쓰는 말"로 보였다)
        .limit(12);
      if (recentError || !recent) {
        console.error(`[${storeLabel(s)}] 최근 제목 조회 실패`);
        failed++;
        return false;
      }
      const recentTitles = recent.map((r) => r.title).filter(Boolean) as string[];
      // 반복 시어를 명시적으로 금지 — "겹치지 않게" 소극 지시로는 '쉼표'류 관성을 못 막음(실측)
      const banned = repeatedTitleWords(recentTitles, [s.name, s.address ?? '']);
      const avoidHint = recentTitles.length
        ? ` 최근 제목들: ${recentTitles.map((t) => `"${t}"`).join(', ')}. 이들과 시작 구조를 반복하지 말 것.`
        : '';
      const angleDirective = daily.directive + avoidHint;
      // 제목 규칙은 본문 단계에 직접 주입(angle에 넣으면 기획 단계에서 유실 — 실측)
      const sn = seasonalContext(Date.now());
      // offering을 넘겨야 제목 few-shot 예시가 업종에 맞는다(안 넘기면 전 업종이 카페 예시를 본다)
      const titleRule = titleDirective(
        daily.titleStyle,
        s.name,
        banned,
        `${sn.month}월 ${sn.season}`,
        offering,
        recentFirstWords(recentTitles),
      );

      const input: DraftInput = {
        store: {
          id: s.id,
          name: s.name,
          industryId: (s.industry_id ?? 'cafe') as IndustryId,
          naverPlaceUrl: s.naver_place_url ?? undefined,
          naverBlogUrl: s.naver_blog_url ?? undefined,
          address: s.address ?? undefined,
          brandTone: (s.brand_tone ?? {}) as BrandTone,
        },
        // 크롤된 매장 실사실(메뉴·가격·영업시간) → 프롬프트 placeFactSection
        place: placeFromBrandTone(s.brand_tone),
        photos: [],
        targetLength: angleLength, // 각도 성격에 맞는 길이(심층=길게, 팁=짧게)
        angle: angleDirective,
        titleRule,
      };

      const bundle = await withDailyRetry(storeLabel(s), () => generateChannelDrafts(input, channels), sleep, isMasked);
      const rows = channels
        .map((ch) => {
          const draft = bundle.perChannel[ch];
          const postChannel = CHANNEL_TO_POST[ch];
          if (!draft || !postChannel) return null;
          return {
            store_id: s.id,
            channel: postChannel,
            title: draft.title ?? (ch === 'naver_blog' ? bundle.master.title : null),
            body_html: draft.bodyHtml ?? null,
            body_plain: draft.bodyPlain ?? null,
            tags: draft.tags ?? [],
            status: 'draft' as const,
            // 폴백·응답 복구·제목 스타일은 저장 후에도 품질 확인에 사용한다.
            metadata: { engineChannel: ch, auto: 'daily', native: draft.meta?.native === true, angle: angle.key, titleStyle: daily.titleStyle.key, degraded: bundle.degraded, ...(bundle.salvaged ? { salvaged: bundle.salvaged } : {}) },
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);
      if (!rows.length) throw new Error('생성된 드래프트 없음');

      // 검토 대상은 자동 복사와 게시 확인을 잠그고 사장님 편집 후에만 풀린다.
      const tone = (s.brand_tone ?? {}) as { place_facts?: { menu?: unknown[] }; offerings?: unknown[] };
      const critical = criticalOf(
        checkPosts(
          rows.map((r) => ({
            channel: r.channel,
            title: r.title,
            bodyPlain: r.body_plain,
            titleStyle: daily.titleStyle.key,
          })),
          s.name,
          {
            storeHasFacts:
              (tone.place_facts?.menu?.length ?? 0) > 0 || (tone.offerings?.length ?? 0) > 0,
          },
        ),
      );

      critical.push(...(bundle.factIssues ?? []));
      if (critical.some((issue) => issue.rule === 'empty')) throw new Error('빈 본문은 저장하지 않습니다.');
      const checkedRows = rows.map((row) => ({ ...row,
        body_html: row.body_html ? safeDraftHtml(row.body_html) : row.body_html,
        metadata: { ...row.metadata, quality: critical, qualityNotes: bundle.master.qualityNotes ?? [],
          reviewRequired: critical.length > 0 || Boolean(bundle.salvaged) },
      }));
      if (Date.now() >= Date.parse(window.end)) throw new Error('KST 기준 생성일이 변경됐습니다.');
      const inserted = await saveDailyDrafts(supabase, s.id, window, plan, checkedRows);

      made++;
      if (bundle.degraded) degraded++;
      if (bundle.salvaged) salvaged++;
      console.log(
        // 제목에는 상호·지역이 그대로 들어간다("옥천 쿵더쿵, …") — 마스킹 중엔 제목도 뺀다
        `[${storeLabel(s)}] ✅ 생성(${inserted.map((p) => p.channel).join('+')})${bundle.degraded ? ' ⚠️폴백 모델' : ''}${bundle.salvaged ? ` ⚠️건져냄(${bundle.salvaged})` : ''} · 각도:${angle.label}${isMasked ? '' : `: ${bundle.master.title}`}`,
      );
      if (critical.length) {
        blocked++;
        console.log(
          // detail에 실제 제목·본문 조각이 들어간다 — 마스킹 중엔 규칙 이름만 남긴다
          `[${storeLabel(s)}] ⛔ 그대로 내보내면 안 되는 결함 ${critical.length}건: ${critical.map((i) => (isMasked ? `[${i.channel}] ${i.rule}` : `[${i.channel}] ${i.rule} — ${i.detail}`)).join(' / ')}`,
        );
      }
      return true;
    };
    try {
      if (!await withDailyGenerationLease(supabase, s.id, processStore)) continue;
    } catch (e) {
      failed++;
      console.error(`[${storeLabel(s)}] ⚠️ 실패: ${e instanceof GenerationReservationError ? e.message : dailyFailure(e)}`);
      if (generationFailure(e).status === 429) {
        console.error('재시도 후에도 요청 제한이 지속돼 남은 매장 생성을 중단합니다.');
        break;
      }
    }

    // 서비스 요청이 한꺼번에 몰리지 않도록 매장 사이에 간격을 둔다.
    if (stores.length > 1 && s !== stores[stores.length - 1]) await sleep(15_000);
  }

  console.log(`\n완료 — 생성 ${made} · 스킵 ${skipped} · 실패 ${failed}${degraded ? ` · ⚠️품질강등 ${degraded}` : ''}${salvaged ? ` · ⚠️건져냄 ${salvaged}` : ''}`);
  // 건진 글은 "실패는 면했지만 온전하지 않은" 상태다. 침묵하면 tags 빠지고 본문 잘린 글이
  // 그대로 사장님께 간다 — 품질 강등과 같은 방식으로 드러낸다.
  if (salvaged > 0) {
    console.log(`⚠️ ${salvaged}건이 깨진 JSON에서 건져낸 글이다 — tags·사진순서가 비고 본문 끝이 잘렸을 수 있다`);
    await sendTelegram(
      `⚠️ 오늘 <b>${salvaged}건</b>이 AI 응답이 깨져 **건져낸 글**이에요.\n글은 나왔지만 해시태그가 비거나 끝이 잘렸을 수 있습니다 — 올리기 전 한 번 봐주세요.`,
    );
  }
  if (degraded > 0) {
    console.log(`⚠️ ${degraded}개 매장에 폴백 모델 사용. 출력 품질 확인 필요`);
    await sendTelegram(`⚠️ 오늘 <b>${degraded}개 매장</b>에 폴백 모델을 사용했어요. 출력 품질을 확인해주세요.`);
  }
  // A single operator chat is shared. Only the owner's own session may show private drafts.
  if (blocked > 0) console.log(`검토 필요한 매장 ${blocked}곳`);
  if (made || failed) await sendTelegram(`오늘 초안 저장 ${made}곳 · 검토 필요 ${blocked}곳 · 생성 실패 ${failed}곳`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error('❌ 실행 실패:', dailyFailure(e));
  process.exit(1);
});
