/**
 * KST 가입일을 지난 온보딩 완료 매장만 점검한다.
 * 선택한 채널의 데일리 초안이 모두 있고 검토·품질 문제가 없어야 통과한다.
 * 실패·보관 행은 실적에서 제외하고 고객이 먼저 게시한 글은 인정한다.
 *
 * 사용법: npx tsx src/check-morning-ready.ts
 * env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { dailyFailure, dailyStores, dailyWindow, readDailyPlan } from './daily-operations.js';
import { checkPosts, criticalOf } from '../../shared/content-engine/quality';
import { storeLabel, isMasked } from './mask.js';

// 로컬 수동 실행 지원 — 다른 운영 스크립트와 동일한 경로에서 env 로드.
loadEnv({ path: resolve(process.cwd(), '../web/.env.local'), quiet: true });
loadEnv({ quiet: true });

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('env 누락: NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}
const supabase = createClient(url, key, { auth: { persistSession: false } });

async function main() {
  const window = dailyWindow();
  const stores = await dailyStores(supabase, { before: window.start });
  if (!stores.length) {
    console.log('오늘 점검 대상 매장이 없습니다.');
    return;
  }
  const unreadable: string[] = [];
  const missing: string[] = [];
  const badQuality: string[] = [];
  // 무게를 나눠 담는다 — 조사 오류 한 건과 화자 붕괴 한 건이 같은 줄에 섞여 있으면
  // 매일 목록만 길어지고 무엇을 먼저 봐야 하는지 사라진다.
  const blocking: string[] = [];

  for (const s of stores) {
    let plan;
    try {
      plan = await readDailyPlan(supabase, s.id, window);
    } catch (error) {
      unreadable.push(`${storeLabel(s)}: ${dailyFailure(error)}`);
      continue;
    }
    if (plan.missing.length) missing.push(`${storeLabel(s)}: ${plan.missing.join(', ')}`);
    if (plan.duplicates.length) blocking.push(`${storeLabel(s)}: 중복 채널 ${plan.duplicates.join(', ')}`);
    if (plan.held.length) blocking.push(`${storeLabel(s)}: 검토 미완료 또는 빈 본문 ${plan.held.length}건`);
    const todays = plan.current;
    if (!todays.length) continue;

    // "있는가"에 더해 "쓸 만한가"까지 본다.
    // 크론은 성공으로 찍히고 초안도 있는데 **내용이 나쁜** 일이 실제로 반복됐다
    // (단문 채널 사실 0건·분량 절반 붕괴·상호 조사 오류). 며칠씩 사람이 못 볼 때가 있어
    // 사람 눈 대신 규칙으로 매일 확인한다.
    // 매장이 가진 사실이 있는지 — 없으면 사실 주입을 요구하지 않는다(고칠 수 없는 지적이 된다)
    const tone = (s.brand_tone ?? {}) as { place_facts?: { menu?: unknown[] }; offerings?: unknown[] };
    const storeHasFacts =
      (tone.place_facts?.menu?.length ?? 0) > 0 || (tone.offerings?.length ?? 0) > 0;

    const issues = checkPosts(
      todays.map((p) => ({
        channel: p.channel as string,
        title: p.title as string | null,
        bodyPlain: p.body_plain as string | null,
        titleStyle: (p.metadata as { titleStyle?: string } | null)?.titleStyle ?? null,
      })),
      s.name,
      { storeHasFacts },
    );
    if (issues.length) {
      // detail에는 실제 제목·본문 조각이 들어간다(예: 제목이 상호로 시작: "옥천 쿵더쿵, …").
      // 공개 로그에선 규칙 이름만 남기고 내용은 뺀다 — 자세한 건 로컬에서 다시 돌려 본다.
      const fmt = (list: typeof issues) =>
        isMasked
          ? `${storeLabel(s)}: ${list.map((i) => `[${i.channel}] ${i.rule}`).join(' / ')}`
          : `${s.name}: ${list.map((i) => `[${i.channel}] ${i.rule} — ${i.detail}`).join(' / ')}`;
      const crit = criticalOf(issues);
      const warns = issues.filter((i) => i.severity === 'warn');
      if (crit.length) blocking.push(fmt(crit));
      if (warns.length) badQuality.push(fmt(warns));
    }
  }

  console.log(
    `대상 매장 ${stores.length} · 조회 실패 ${unreadable.length} · 초안 누락 ${missing.length} · 게시 보류 ${blocking.length} · 품질 경고 ${badQuality.length}`,
  );
  for (const failure of unreadable) console.error(`❌ 조회 실패: ${failure}`);
  // 치명적인 것을 맨 위에 — 목록이 길어지면 아래는 안 읽힌다.
  if (blocking.length) {
    console.error('⛔ 그대로 내보내면 안 되는 결함:');
    for (const b of blocking) console.error(`   ${b}`);
  }
  if (missing.length) {
    console.error(`❌ 오늘 자동 초안 누락: ${missing.join(' / ')}`);
  }
  if (badQuality.length) {
    console.error('⚠️ 고쳐서 내보내야 할 것:');
    for (const b of badQuality) console.error(`   ${b}`);
  }
  if (unreadable.length || missing.length || blocking.length || badQuality.length) process.exit(1);
  console.log('✅ 대상 매장의 모든 선택 채널에 오늘 초안 준비됨 (품질 점검 통과)');
}

main().catch((e) => {
  console.error('❌ 검증 실행 실패:', dailyFailure(e));
  process.exit(1);
});
