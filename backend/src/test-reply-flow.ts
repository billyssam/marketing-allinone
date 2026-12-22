/**
 * 답글 경로 실검증 — **가짜 대량 데이터로.**
 *
 * 왜 필요한가: 여정 검증은 "답글 완료 버튼: 있음"까지만 본다.
 * **버튼이 있다는 건 답글이 나갔다는 뜻이 아니다.** 실사용자가 없으니 실제로 눌린 적도 없고,
 * 그래서 이 경로는 만들어진 뒤 한 번도 끝까지 돈 적이 없다.
 *
 * 여기서 검증하는 것(전부 실제 브라우저 + DB 되읽기):
 *   A. 답글 완료를 누르면 **DB에 reply_sent_at이 실제로 찍히는가**
 *   B. 화면 KPI(답글 대기·부정 미답)가 그만큼 줄어드는가
 *   C. 리뷰가 100건을 넘어도 **미답이 먼저 보이는가**(최신순으로만 자르면 오래된 미답이 사라진다)
 *   D. 취소(unmark)가 되는가 — 실수로 눌렀을 때 되돌릴 수 있어야 한다
 *   E. 🔴 **남의 매장 리뷰를 못 건드리는가** — `markReplySent`는 리뷰 id만 받고
 *      소유권을 코드로 확인하지 않는다. RLS가 유일한 방어선이라 반드시 뚫어봐야 한다.
 *
 * 사용법: npx tsx src/test-reply-flow.ts --url=https://marketing-allinone.vercel.app
 *         npx tsx src/test-reply-flow.ts --cleanup-only --run=<실행 시 안내된 UUID>
 */
import { runScreen, screenLogin, screenOrigin, type ScreenOwner } from './screen-fixture.js';
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { chromium, type Page } from 'playwright';

loadEnv({ path: resolve(process.cwd(), '../web/.env.local'), quiet: true });
loadEnv({ quiet: true });

const BASE = screenOrigin(process.argv.find(a => a.startsWith('--url='))?.slice(6) ?? 'http://localhost:3500');
const BULK = Number(process.argv.find((a) => a.startsWith('--bulk='))?.split('=')[1] ?? 120);

const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false },
});

let stage = 'QA 준비·화면';
const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail: string) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✅' : '🔴'} ${name} — ${detail}`);
}

async function text(page: Page, waitMs = 12_000): Promise<string> {
  const deadline = Date.now() + waitMs;
  let out = '';
  do {
    out = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    if (out.length > 50) return out;
    await page.waitForTimeout(500);
  } while (Date.now() < deadline);
  return out;
}

async function seed(p: ScreenOwner, reviewCount: number) {
  const store = { id: p.storeId };
  // 실제 크롤러와 **같은 모양으로** 넣는다 — 모양이 다르면 화면이 다르게 동작한다
  const sentiments = ['negative', 'neutral', 'positive'] as const;
  const rows = Array.from({ length: reviewCount }, (_, i) => {
    const sentiment = sentiments[i % 3];
    return {
      store_id: store.id,
      source: 'naver_place',
      external_id: `fake-${p.store}-${i}`,
      author_display: `손님${String(i + 1).padStart(3, '0')}`,
      content:
        sentiment === 'negative'
          ? `${i + 1}번째 후기 — 웨이팅이 너무 길었어요. 주문한 음료도 늦게 나왔습니다.`
          : sentiment === 'positive'
            ? `${i + 1}번째 후기 — 원두 향이 정말 좋았고 사장님이 친절하셨어요.`
            : `${i + 1}번째 후기 — 무난했습니다. 자리는 조금 좁아요.`,
      rating: sentiment === 'negative' ? 2 : sentiment === 'positive' ? 5 : 3,
      sentiment,
      // 오래된 것부터 — 100건 잘림 경계를 만들기 위해 날짜를 넓게 편다
      posted_at: new Date(Date.now() - (reviewCount - i) * 3_600_000).toISOString(),
      reply_draft: `손님${String(i + 1).padStart(3, '0')}님, 소중한 후기 감사합니다. — ${p.store}`,
    };
  });
  for (let i = 0; i < rows.length; i += 50) {
    const { error: rErr } = await sb.from('reviews').insert(rows.slice(i, i + 50));
    if (rErr) throw new Error(`리뷰 주입 실패: ${rErr.message}`);
  }
}

async function main(mine: ScreenOwner, other: ScreenOwner) {
  if (!Number.isInteger(BULK) || BULK < 1 || BULK > 1000) throw new Error('검증 리뷰 수 오류');
  await seed(mine, BULK);
  await seed(other, 3);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    locale: 'ko-KR',
  });
  const page = await ctx.newPage();

  try {
    await screenLogin(page, BASE, '/reviews', mine);
    await page.goto(`${BASE}/reviews`, { waitUntil: 'domcontentloaded' });
    const before = await text(page);
    if (/로그인하세요/.test(before)) throw new Error('로그인이 안 됐다 — 이후 판정이 전부 무의미해진다');

    // ── C. 대량일 때 **부정 미답이 전부** 보이는가 ─────────────────────
    // 화면은 "부정 리뷰가 맨 위로 올라와 놓치지 않아요"라고 약속한다. 그런데 그 정렬은
    // **서버가 100건으로 자른 뒤에** 돌기 때문에, 잘린 쪽에 있던 부정은 영영 안 보인다.
    // 주입 데이터는 3건마다 부정(i%3==0) → 손님001이 가장 오래된 부정이다.
    const oldestNegative = '손님001';
    check(
      `대량(${BULK}건)에서 가장 오래된 부정 미답이 화면에 있다`,
      before.includes(oldestNegative),
      before.includes(oldestNegative)
        ? `${oldestNegative} 보임 — 부정 우선 정렬이 자르기보다 먼저 돈다`
        : `${oldestNegative}이 잘렸다 — "부정을 놓치지 않는다"는 약속이 깨진다`,
    );

    // ── A. 답글 완료를 누르면 DB에 실제로 찍히는가 ──────────────────────
    const btn = page.getByRole('button', { name: '발송 완료 체크', exact: true }).first();
    const hasBtn = (await btn.count()) > 0;
    if (!hasBtn) {
      check('답글 완료 버튼', false, '버튼을 못 찾았다 — 여기서 끝');
    } else {
      const { count: sentBefore } = await sb.from('reviews')
        .select('id', { count: 'exact', head: true }).eq('store_id', mine.storeId).not('reply_sent_at', 'is', null);
      await btn.click();
      await page.waitForTimeout(4000);
      const { count: sentAfter } = await sb.from('reviews')
        .select('id', { count: 'exact', head: true }).eq('store_id', mine.storeId).not('reply_sent_at', 'is', null);
      check(
        '답글 완료 → DB에 reply_sent_at 기록',
        (sentAfter ?? 0) > (sentBefore ?? 0),
        `보낸 답글 ${sentBefore ?? 0} → ${sentAfter ?? 0}`,
      );

      // ── B. 화면 숫자가 따라 줄어드는가 ────────────────────────────────
      await page.goto(`${BASE}/reviews`, { waitUntil: 'domcontentloaded' });
      const after = await text(page);
      const pending = (s: string) => Number(/답글 대기 (\d+)/.exec(s)?.[1] ?? '-1');
      check(
        '화면 "답글 대기"가 줄어든다',
        pending(after) >= 0 && pending(after) < pending(before),
        `${pending(before)} → ${pending(after)}`,
      );
    }

    // 동일 실행에서 생성한 두 QA 계정만 비교한다. 읽기 실패를 접근 차단으로 오판하지 않는다.
    stage = '비교 QA 리뷰 조회';
    const sample = await sb.from('reviews').select('id,reply_sent_at')
      .eq('store_id', other.storeId).limit(1).single();
    if (sample.error || !sample.data?.id || sample.data.reply_sent_at !== null) throw new Error('비교할 QA 리뷰 없음');
    const anon = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY)?.trim();
    if (!anon) {
      check('매장별 리뷰 분리(RLS)', false, '검증용 공개 키 없음');
    } else {
      const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, anon, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      stage = 'QA RLS 로그인';
      const signed = await client.auth.signInWithPassword({ email: mine.email, password: mine.password });
      if (signed.error || !signed.data.user?.id || !signed.data.session) {
        if (signed.error) stage += ' HTTP ' + (signed.error.status ?? 'unknown');
        throw new Error('QA 로그인 확인 실패');
      }
      stage = 'QA 로그인 계정과 매장 소유자 대조';
      const owners = await sb.from('stores').select('id,owner_id').in('id', [mine.storeId, other.storeId]);
      const mineId = owners.data?.find(s => s.id === mine.storeId)?.owner_id;
      const otherId = owners.data?.find(s => s.id === other.storeId)?.owner_id;
      if (owners.error || !mineId || !otherId || mineId === otherId || signed.data.user.id !== mineId
        || signed.data.session.user.id !== mineId || !signed.data.user.email
        || signed.data.user.email.toLowerCase() !== mine.email.toLowerCase()
        || (mine.id !== mineId || other.id !== otherId)) throw new Error('QA 소유자 불일치');
      stage = 'QA 본인 리뷰 조회';
      const own = await client.from('reviews').select('id').eq('store_id', mine.storeId).limit(1).single();
      if (own.error || !own.data?.id) throw new Error('QA 본인 매장 확인 실패');
      stage = '다른 QA 매장 리뷰 변경 차단·재조회';
      const denied = await client.from('reviews').update({ reply_sent_at: new Date().toISOString() })
        .eq('store_id', other.storeId).eq('id', sample.data.id).select('id');
      const after = await sb.from('reviews').select('id,reply_sent_at')
        .eq('store_id', other.storeId).eq('id', sample.data.id).single();
      const blocked = (denied.error ? denied.error.code === '42501' : denied.data?.length === 0)
        && !after.error && after.data?.id === sample.data.id && after.data.reply_sent_at === null;
      check('매장별 리뷰 분리(RLS)', blocked, blocked ? '다른 QA 매장 변경 없음' : '접근 차단 결과 확인 실패');
    }

    stage = '완료 취소·정리';
    // ── D. 취소가 되는가 (새로고침 뒤에도) ─────────────────────────────
    // 카드에 '완료 취소' 버튼은 있지만, 완료한 리뷰는 정렬상 맨 뒤로 가서
    // 미답이 limit을 넘는 매장에선 **목록 밖으로 밀려 손이 닿지 않는다.**
    // 그래서 "버튼이 코드에 있는가"가 아니라 **새로고침한 화면에 실제로 있는가**로 본다.
    await page.goto(`${BASE}/reviews`, { waitUntil: 'domcontentloaded' });
    await text(page);
    // 기본 탭은 '답글 대기'라 완료된 건 당연히 안 보인다(그게 맞다).
    // 되돌리려면 '전체'로 가야 하는데, **거기에도 없으면** 100건 자르기에 밀린 것이다.
    const allTab = page.getByRole('button', { name: /^전체/ }).first();
    if (await allTab.count()) { await allTab.click(); await page.waitForTimeout(1200); }
    const undo = page.getByRole('button', { name: /완료 취소/ }).first();
    const undoable = (await undo.count()) > 0;
    check('완료 체크를 새로고침 뒤에도 되돌릴 수 있다', undoable,
      undoable ? "'완료 취소' 버튼이 화면에 남아 있다" : '완료한 리뷰가 목록 밖으로 밀렸다 — 잘못 누르면 되돌릴 수 없다');
    if (undoable) {
      await undo.click();
      await page.waitForTimeout(3500);
      const { count: backToPending } = await sb.from('reviews')
        .select('id', { count: 'exact', head: true }).eq('store_id', mine.storeId).not('reply_sent_at', 'is', null);
      check('취소가 DB에도 반영된다', (backToPending ?? -1) === 0, `보낸 답글 ${backToPending ?? '?'}건`);
    }

  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${'━'.repeat(56)}\n검증 ${results.length}건 · 통과 ${results.length - failed.length} · 실패 ${failed.length}`);
  if (failed.length) {
    console.log('\n실패:');
    for (const f of failed) console.log(`  🔴 ${f.name} — ${f.detail}`);
    process.exitCode = 1;
  }
}

runScreen(sb, 'reply', main).catch(() => {
  console.error(`검증 실패 — 마지막 단계 ${stage}. QA 정리 결과도 확인하세요.`);
  process.exitCode = 1;
});
