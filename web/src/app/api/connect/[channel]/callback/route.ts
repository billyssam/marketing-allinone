import { NextRequest, NextResponse } from 'next/server';
import { verifyBoundOAuthState } from '@shared/channels/oauth-state';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import { oauthConfigOf, redirectUriFor } from '@shared/channels/oauth-config';
import { metaSubject } from '@shared/channels/meta-subject';
import { verifyOAuthIdentity } from '@shared/channels/oauth-identity';
import { saveVerifiedConnection } from '@shared/channels/save-connection';
import { saveMetaConnection } from '@shared/channels/save-meta-connection';
import { appOrigin } from '@shared/request-origin';
import { exchangeSocialCode, threadsIdentity } from '@shared/channels/social-oauth';
import { FACEBOOK_SELECTION_COOKIE, FACEBOOK_SELECTION_PATH, sealFacebookSelection } from '@shared/channels/facebook-selection';

export const runtime = 'nodejs';

/**
 * 연결 콜백 — 코드를 토큰으로 바꿔 저장한다.
 *
 * 실패해도 고객에게 우리 사정(App ID·심사·에러 원문)을 보여주지 않는다.
 * 화면엔 "연결하지 못했어요"까지만 두고, 원인은 서버 로그와 activity_log 에 남긴다 —
 * 조용히 넘어가면 왜 안 붙는지 영영 모른다.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ channel: string }> }) {
  const { channel } = await ctx.params;
  const url = new URL(appOrigin(req));
  url.search = req.nextUrl.search;
  const cfg = oauthConfigOf(channel);
  const clearNonce = (response: NextResponse) => {
    if (cfg) response.cookies.set(`maio_oauth_${channel}`, '', { httpOnly: true, secure: url.protocol === 'https:',
      sameSite: 'lax', path: `/api/connect/${channel}/callback`, maxAge: 0 });
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
  };
  const back = (q: string) => clearNonce(NextResponse.redirect(new URL(`/channels?${q}`, url.origin)));

  if (!cfg) return back('error=unknown_channel');

  const clientId = process.env[cfg.clientIdEnv];
  const secret = process.env[cfg.clientSecretEnv];
  if (!clientId || !secret) return back('error=not_ready');

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!state || (!code && !url.searchParams.get('error'))) return back('error=connect_failed');

  const verified = verifyBoundOAuthState(state, secret, channel, req.cookies.get(`maio_oauth_${channel}`)?.value);
  // 🔴 서명이 안 맞으면 **남이 만든 링크**다. 절대 저장하지 않는다.
  if (!verified || verified.channel !== channel) return back('error=connect_failed');
  if (url.searchParams.get('error')) return back('canceled=1');
  if (!code) return back('error=connect_failed');

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return clearNonce(NextResponse.redirect(new URL('/login', url.origin)));

  // state 의 매장이 **지금 로그인한 사람의 매장**인지 다시 확인한다(서명만 믿지 않는다)
  const { data: store } = await supabase.from('stores').select('id').eq('owner_id', user.id).maybeSingle();
  if (!store || store.id !== verified.storeId) return back('error=connect_failed');

  const admin = createServiceClient();
  const logFail = async (why: string) => {
    await admin.from('activity_log').insert({
      owner_id: user.id,
      store_id: store.id,
      event: 'channel_connect_failed',
      detail: { channel, message: why.slice(0, 500), at: new Date().toISOString() },
    }).then(() => {}, () => {});
  };

  try {
    const rows = { store_id: store.id, channel_id: channel, status: 'connected' };
    const metadata = { connectedAt: new Date().toISOString(), via: channel, identityVerified: true };
    if (channel === 'facebook' || channel === 'threads' || channel === 'instagram') {
      const token = await exchangeSocialCode(channel, cfg, { clientId, secret, code, redirectUri: redirectUriFor(url.origin, channel) });
      if (channel === 'facebook') {
        const pending = sealFacebookSelection(user.id, store.id, token, secret);
        const response = NextResponse.redirect(new URL(FACEBOOK_SELECTION_PATH, url.origin));
        response.cookies.set(FACEBOOK_SELECTION_COOKIE, pending, {
          httpOnly: true, secure: url.protocol === 'https:', sameSite: 'lax',
          path: FACEBOOK_SELECTION_PATH, maxAge: 600,
        });
        response.headers.set('Cache-Control', 'no-store');
        response.headers.set('Referrer-Policy', 'no-referrer');
        return clearNonce(response);
      }
      const verifyGrant = async () => {
        const identity = channel === 'threads'
          ? await threadsIdentity(token.accessToken, token.subjectId)
          : await verifyOAuthIdentity(channel, token.accessToken);
        const subject = await metaSubject(channel === 'threads'
          ? { channel, clientId, verifiedExternalId: identity.externalId }
          : { channel, clientId, userAccessToken: token.accessToken, targetId: identity.externalId });
        return { identity, subject };
      };
      const { identity, subject } = await verifyGrant();
      const saved = await saveMetaConnection(admin, {
        ...rows, external_id: identity.externalId,
        access_token: token.accessToken, refresh_token: null,
        expires_at: new Date(token.issuedAt + token.expiresIn * 1000).toISOString(),
        metadata: { ...metadata, connectedAt: new Date(token.issuedAt).toISOString(),
          tokenIssuedAt: token.issuedAt, tokenLifetimeSeconds: token.expiresIn,
          ...subject, ...(channel === 'threads' ? { permissionMode: 'read' } : {}) },
      }, async () => {
        const current = await verifyGrant();
        return current.identity.externalId === identity.externalId
          && current.subject.metaAppId === subject.metaAppId
          && current.subject.metaAppUserId === subject.metaAppUserId;
      });
      if (!saved) { await logFail('연결 정보 저장 실패'); return back('error=connect_failed'); }
      return back(`connected=${channel}`);
    }
    if (channel !== 'google_business') return back('error=unknown_channel');
    const origin = url.origin;
    const form = new URLSearchParams({
      client_id: clientId,
      client_secret: secret,
      redirect_uri: redirectUriFor(origin, channel),
      code,
      grant_type: 'authorization_code',
    });
    const res = await fetch(cfg.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form, signal: AbortSignal.timeout(10_000), redirect: 'error', cache: 'no-store',
    });
    const text = await res.text();
    if (!res.ok) {
      // ⚠️ 원문에 client_secret 이 섞일 수 있으니 그대로 남기지 않는다
      await logFail(`token HTTP ${res.status}`);
      return back('error=connect_failed');
    }
    const token = JSON.parse(text);
    if (token?.error || typeof token?.access_token !== 'string' || !token.access_token || /\s/.test(token.access_token)
      || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0
      || typeof token.refresh_token !== 'string' || !token.refresh_token || /\s/.test(token.refresh_token)) {
      await logFail('구글 계정 연결에 필요한 토큰 정보가 올바르지 않습니다');
      return back('error=connect_failed');
    }
    const expiresAt = new Date(Date.now() + token.expires_in * 1000).toISOString();
    const identity = await verifyOAuthIdentity(channel, token.access_token);
    const saved = await saveVerifiedConnection(admin, { ...rows, external_id: identity.externalId,
      access_token: token.access_token, refresh_token: token.refresh_token, expires_at: expiresAt, metadata });
    if (!saved) {
      await logFail('연결 정보 저장 실패');
      return back('error=connect_failed');
    }

    return back(`connected=${channel}`);
  } catch (e) {
    // Network errors can embed request URLs or credentials; never persist arbitrary error text.
    await logFail('연결 검증 또는 저장 실패');
    return back('error=connect_failed');
  }
}
