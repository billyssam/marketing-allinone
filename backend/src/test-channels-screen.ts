/**
 * 채널 연결 화면 실검증 — **실데이터로 열어서.**
 *
 * 왜: 이 화면의 유일한 일은 "지금 뭘 하면 하나가 더 열리는가"에 답하는 것이다.
 * 그런데 그 답이 맞으려면 세 가지가 동시에 참이어야 한다 —
 * ①행동별로 묶여 있고 ②각 채널 실적이 DB와 같고 ③못 여는 건 이유가 적혀 있어야 한다.
 * 목업으로 보면 셋 다 통과한 것처럼 보인다(2026-09-08에 그렇게 데었다).
 *
 * 사용법: npx tsx src/test-channels-screen.ts --url=https://marketing-allinone.vercel.app
 */
import { runScreen, screenLogin, screenOrigin, type ScreenOwner } from './screen-fixture.js';
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { chromium, type Page } from 'playwright';

loadEnv({ path: resolve(process.cwd(), '../web/.env.local'), quiet: true });
loadEnv({ quiet: true });

const BASE = screenOrigin(process.argv.find(a => a.startsWith('--url='))?.slice(6) ?? 'http://localhost:3500');
const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false },
});

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail: string) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✅' : '🔴'} ${name} — ${detail}`);
}

async function text(page: Page, waitMs = 15_000): Promise<string> {
  const deadline = Date.now() + waitMs;
  let out = '';
  do {
    out = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    if (out.length > 200) return out;
    await page.waitForTimeout(500);
  } while (Date.now() < deadline);
  return out;
}

async function main(owner: ScreenOwner) {
  const store = { id: owner.storeId };
  // 실적이 화면 숫자와 맞는지 보려고 **정확한 개수**를 심는다: 블로그 만든 글 5 · 게시 기록 2
  const rows = Array.from({ length: 5 }, (_, i) => ({
    store_id: store.id, channel: 'blog',
    title: `채널검증 ${i}`, body_html: `<p>${'가'.repeat(200)}</p>`, body_plain: '가'.repeat(200),
    status: i < 2 ? 'published' : 'draft',
    published_at: i < 2 ? new Date().toISOString() : null,
  }));
  const { error } = await sb.from('posts').insert(rows);
  if (error) throw new Error('채널 QA 초안 준비 실패');

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ko-KR' });
  const page = await ctx.newPage();

  try {
    await screenLogin(page, BASE, '/channels', owner);
    const screen = await text(page);
    if (/로그인하세요/.test(screen)) throw new Error('로그인 실패 — 이후 판정이 무의미');

    // ① 행동별로 묶였는가 — 우리 분류(유입/판매/재방문/광고)가 아니라
    check('행동별로 묶여 있다', /초안을 준비합니다/.test(screen) && /키를 넣으면 열립니다/.test(screen) && /아직 못 엽니다/.test(screen),
      '초안·키 등록·준비 중 그룹 확인');
    check('우리 분류로 묶여 있지 않다', !/유입 · 손님을 데려온다/.test(screen),
      /유입 · 손님을 데려온다/.test(screen) ? '옛 분류가 남아 있다' : '옛 분류 없음');

    // ② 실적이 DB와 같은가 — "연결됨"이라고 적고 0건이면 그게 보여야 한다
    check('블로그 실적이 DB와 같다', /만든 글 5 · 게시 기록 2/.test(screen),
      /만든 글 5 · 게시 기록 2/.test(screen) ? '만든 글 5 · 게시 기록 2' : '게시 기록 수치 불일치');

    // ③ 못 여는 이유가 적혀 있는가 — "준비 중"으로 뭉뚱그리면 안 된다
    const vague = (screen.match(/아직 준비 중이에요/g) ?? []).length;
    check('못 여는 채널에 진짜 이유가 있다', vague === 0,
      vague === 0 ? '뭉뚱그린 문구 0건' : `"아직 준비 중이에요"가 ${vague}건 — 이유를 안 적었다`);

    /**
     * ③-2 🔴 **고객 화면에 우리 사정이 새면 안 된다.**
     * Meta App ID·심사 진행·알리고 계정은 **운영자가 한 번** 하는 일이고,
     * 고객은 그게 뭔지 알 필요도 없고 알아도 할 수 있는 게 없다.
     * 실제로 "Meta 심사 4~6주 — App ID 대기"를 고객 화면에 띄우고 있었다(2026-09-09).
     */
    const leaked = ['App ID', 'Meta 앱', '알리고', 'client_id', 'client_secret', '환경변수']
      .filter((w) => screen.includes(w));
    check('고객 화면에 운영자 용어가 없다', leaked.length === 0,
      leaked.length === 0 ? '노출 0건' : `노출: ${leaked.join(', ')}`);

    // ④ 키 입력이 실제로 열리고 발급처로 보내는가
    const keyBtn = page.getByRole('button', { name: /키 넣기/ }).first();
    const hasKeyBtn = (await keyBtn.count()) > 0;
    check('키를 넣을 곳이 있다', hasKeyBtn, hasKeyBtn ? '[키 넣기] 버튼 있음' : '키를 넣을 화면이 없다');
    if (hasKeyBtn) {
      await keyBtn.click();
      await page.waitForTimeout(1200);
      const sheet = await text(page);
      check('발급처로 바로 갈 수 있다', /발급받기/.test(sheet),
        /발급받기/.test(sheet) ? '발급 링크 있음' : '어디서 받는지 안 알려준다');
      check('등록 정보의 용도와 해제 또는 승인 절차가 보인다',
        /발급받은 키로 매출과 주문을 확인해요.*발급처에서 언제든 해제|채널 정보만 저장해요.*템플릿 승인을 별도로 확인/.test(sheet),
        '실제 고객 안내 문구 확인');
      await page.getByRole('button', { name: '나중에', exact: true }).last().click();
    }

    // ⑤ 모바일은 설치 없이 쓰고, PC 설치 안내에는 실제 파일이 있어야 한다.
    // 확장 감지가 끝나야 안내와 링크가 함께 나타난다. 초기 화면 문자열을 재사용하지 않는다.
    const guide = page.getByRole('link', { name: '설치 방법 보기', exact: true });
    await guide.waitFor({ state: 'visible', timeout: 15_000 });
    const mobileHelp = page.locator('main p').filter({ hasText: /휴대폰에서는 초안을 복사/ })
      .filter({ hasText: /확장은 설치하지 않아도 됩니다/ });
    check('모바일은 확장 없이 직접 게시할 수 있다',
      await mobileHelp.isVisible(),
      '복사 경로와 선택 설치 안내');
    await guide.click();
    await page.getByRole('link', { name: /PC 크롬 확장(?: \d+\.\d+\.\d+)? 내려받기/ }).waitFor({ state: 'visible' });
    const downloadHref = await page.getByRole('link', { name: /PC 크롬 확장(?: \d+\.\d+\.\d+)? 내려받기/ }).getAttribute('href');
    const downloadUrl = downloadHref ? new URL(downloadHref, BASE) : null;
    const download = downloadUrl?.origin === BASE ? await page.request.get(downloadUrl.href, { maxRedirects: 0 }) : null;
    check('확장 설치 파일을 실제로 받을 수 있다',
      Boolean(download?.ok() && download.headers()['content-type']?.includes('zip')),
      download?.ok() ? 'ZIP 다운로드 정상' : '설치 파일을 받을 수 없음');

  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${'━'.repeat(56)}\n검증 ${results.length}건 · 통과 ${results.length - failed.length} · 실패 ${failed.length}`);
  if (failed.length) process.exitCode = 1;
}

runScreen(sb, 'channels', main).catch(() => {
  console.error('검증 실패 — QA 준비, 로그인, 화면 또는 정리 결과를 확인하세요.');
  process.exitCode = 1;
});
