import { NextRequest, NextResponse } from 'next/server';
import { createHmac, randomBytes } from 'node:crypto';
import { createClient } from '@/lib/supabase/server';
import { oauthConfigOf, buildAuthUrl } from '@shared/channels/oauth-config';
import { appOrigin } from '@shared/request-origin';

export const runtime = 'nodejs';

/**
 * 채널 연결 시작 — 고객을 해당 서비스의 로그인 화면으로 보낸다.
 *
 * 고객이 하는 일은 **버튼 한 번**이다. 앱 등록·심사는 우리가 이미 끝내 뒀고,
 * 고객은 App ID 가 뭔지 몰라도 된다([[feedback-operator-vs-customer-setup]]).
 *
 * 🔴 `state` 를 빼면 CSRF 로 **남의 계정이 내 매장에 붙을 수 있다.**
 * 그래서 매장 id + 무작위 nonce 를 서명해 넣고, 콜백에서 서명을 검증한다.
 * 서명과 시작 브라우저의 nonce 쿠키가 모두 일치할 때만 연결한다.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ channel: string }> }) {
  const { channel } = await ctx.params;
  const origin = appOrigin(req);
  const cfg = oauthConfigOf(channel);
  if (!cfg) {
    return NextResponse.redirect(new URL('/channels?error=unknown_channel', origin));
  }

  const clientId = process.env[cfg.clientIdEnv];
  const secret = process.env[cfg.clientSecretEnv];
  if (!clientId || !secret) {
    // 우리 준비가 안 됐다 — 고객에게 "곧 열려요"로 되돌린다(App ID 얘기를 꺼내지 않는다)
    return NextResponse.redirect(new URL('/channels?error=not_ready', origin));
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(new URL('/login', origin));

  const { data: store } = await supabase.from('stores').select('id').eq('owner_id', user.id).maybeSingle();
  if (!store) return NextResponse.redirect(new URL('/onboarding', origin));

  // state = 매장·채널·nonce 를 담고 우리 시크릿으로 서명. 콜백에서 위조를 잡는다.
  const nonce = randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    storeId: store.id as string,
    channel,
    nonce,
    at: Date.now(),
  });
  const body = Buffer.from(payload).toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  const state = `${body}.${sig}`;

  // URL 조립은 shared 에 두고 테스트로 지킨다 — 파라미터 하나가 빠져도 실제 OAuth 를
  // 돌려야만 알 수 있는 종류의 결함이라, 라우트 안에 두면 영영 검증이 안 된다.
  const response = NextResponse.redirect(buildAuthUrl({ cfg, clientId, origin, channel, state }));
  response.cookies.set(`maio_oauth_${channel}`, nonce, {
    httpOnly: true, secure: new URL(origin).protocol === 'https:', sameSite: 'lax',
    path: `/api/connect/${channel}/callback`, maxAge: 600,
  });
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}
