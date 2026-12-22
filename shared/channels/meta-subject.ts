import { FACEBOOK_GRAPH_BASE } from './oauth-config';

type MetaLogin =
  | { channel: 'instagram' | 'facebook'; clientId: string; userAccessToken: string; targetId: string }
  | { channel: 'threads'; clientId: string; verifiedExternalId: string };

/** The callback subject belongs to the OAuth app, not necessarily the publishing target. */
export async function metaSubject(login: MetaLogin, fetcher: typeof fetch = fetch) {
  try {
    if (!login.clientId || /\s/.test(login.clientId)) throw new Error();
    let subject: unknown;
    if (login.channel === 'threads') {
      // threadsIdentity already checked /me against the code exchange.
      subject = login.verifiedExternalId;
    } else {
      const token = login.userAccessToken;
      if (!token || token.length > 8192 || /\s/.test(token)) throw new Error();
      const response = await fetcher(`${FACEBOOK_GRAPH_BASE}/me?fields=id`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
        redirect: 'error', cache: 'no-store',
      });
      if (!response.ok) throw new Error();
      const body = await response.json();
      if (body?.error || body?.id === login.targetId) throw new Error();
      subject = body?.id;
    }
    if (typeof subject !== 'string' || !/^[1-9]\d*$/.test(subject)) throw new Error();
    return { metaAppId: login.clientId, metaAppUserId: subject };
  } catch {
    // Neither provider bodies nor transport errors may escape into activity logs.
    throw new Error('앱 사용자 식별자를 확인하지 못했습니다.');
  }
}
