/**
 * 사장님 아침 알림. 푸시 서비스 접수와 실제 기기 수신은 따로 확인한다.
 * 사용법: npx tsx src/send-morning-push.ts [--dry] [--store=<uuid>]
 */
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { morningDrafts, morningSender, morningTargets, morningWindow } from './morning-delivery.js';
// 발송·만료정리 규칙은 공용 모듈 하나만 쓴다 — 두 벌이면 한쪽만 고쳐지고 다른 쪽이 낡는다
import { configurePush, pushToOwner } from './push.js';
import { storeLabel } from './mask.js';

loadEnv({ path: resolve(process.cwd(), '../web/.env.local'), quiet: true });
loadEnv({ quiet: true });

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const APP = process.env.PILOT_APP_URL ?? 'https://marketing-allinone.vercel.app';

if (!url || !key) {
  console.error('env 누락: NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}
if (!configurePush()) {
  // 조용히 성공하면 "알림이 왜 안 오지"를 아무도 못 찾는다 — 명시적으로 실패시킨다
  console.error('알림 키가 없거나 서로 맞지 않습니다: NEXT_PUBLIC_VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY');
  process.exit(1);
}

const supabase = createClient(url, key, { auth: { persistSession: false } });

async function main() {
  const window = morningWindow();
  const { stores, dry } = await morningTargets(supabase, process.argv.slice(2));
  if (!stores.length) {
    console.log('대상 매장 없음. 종료.');
    return;
  }

  let sent = 0, skipped = 0, gone = 0, failed = 0, alreadyAccepted = 0;
  let candidates = 0, held = 0, pending = 0, ambiguous = 0, duplicates = 0;

  for (const store of stores) {
    const label = storeLabel(store);
    try {
      const drafts = await morningDrafts(supabase, store, window);
      held += drafts.held;
      duplicates += drafts.duplicates;
      if (drafts.held) console.log(`[${label}] 검토 대기·빈 본문 ${drafts.held}건 제외`);
      if (drafts.duplicates) console.error(`[${label}] 중복 채널 ${drafts.duplicates}개 제외. 게시 상태 확인 필요`);
      if (!drafts.ready) {
        console.log(`[${label}] 바로 쓸 수 있는 오늘 초안 없음. 알림 생략`);
        skipped++;
        continue;
      }
      candidates++;
      if (dry) {
        console.log(`[${label}] 모의 점검. 채널 ${drafts.ready}개 알림 대상`);
        continue;
      }

      const res = await pushToOwner(supabase, store.owner_id, {
        title: `${store.name} · 오늘 글 준비됐어요`,
        body: `${drafts.ready}개 채널에 맞춰 쓴 초안이 있어요. 내용을 확인하고 올려주세요.`,
        tag: 'daily',
        url: `${APP}/dashboard`,
      }, morningSender(supabase, store, window.day));
      sent += res.sent;
      gone += res.gone;
      failed += res.failed;
      pending += res.pending ?? 0;
      ambiguous += res.ambiguous ?? 0;
      alreadyAccepted += res.alreadyAccepted ?? 0;
      if (res.pending || res.ambiguous) {
        console.error(`[${label}] 처리 중 ${res.pending ?? 0} · 접수 불명 ${res.ambiguous ?? 0}. 자동 재발송 보류`);
      }
      if (!res.sent && !res.failed && !res.gone && !res.alreadyAccepted) {
        console.log(`[${label}] 구독 기기 없음(알림 미설정)`);
        skipped++;
      } else {
        console.log(`[${label}] 서비스 접수 ${res.sent} · 기존 접수 제외 ${res.alreadyAccepted ?? 0} · 만료 ${res.gone} · 실패 ${res.failed}`);
      }
    } catch {
      failed++;
      console.error(`[${label}] 알림 대상 또는 처리 결과를 확인하지 못했습니다.`);
    }
  }

  console.log(`${dry ? '모의 점검' : '아침 알림'} 대상 매장 ${candidates} · 생략 ${skipped} · 검토 보류 글 ${held} · 중복 채널 ${duplicates}`);
  console.log(`서비스 접수 ${sent} · 기존 접수 제외 ${alreadyAccepted} · 만료 ${gone} · 실패 ${failed} (처리 중 ${pending}, 접수 불명 ${ambiguous} 포함)`);
  if (failed || duplicates) process.exit(1);
}

main().catch(() => {
  console.error('아침 알림 작업 실패. 실행 옵션과 대상 매장 조회를 확인해주세요.');
  process.exit(1);
});
