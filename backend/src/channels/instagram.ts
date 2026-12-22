import type { ChannelAdapter, Connection, DraftContent, PublishResult, StoreContext } from '../../../shared/channels/adapter.js';
import { FACEBOOK_GRAPH_BASE as GRAPH } from '../../../shared/channels/oauth-config.js';
import { verifyOAuthIdentity } from '../../../shared/channels/oauth-identity.js';
import { socialConnectionUsable } from '../../../shared/channels/social-oauth.js';

const idPattern = /^\d+$/;
const tagPattern = /#[\p{L}\p{M}\p{N}_]+/gu;

// Facebook Login /media accepts up to 2,200 characters, 30 hashtags, 20 mentions.
// Check the assembled caption. A longer tag (e.g. #서울역) does not cover #서울.
function imageCaption(draft: DraftContent): string | null {
  const body = draft.bodyPlain ?? '';
  const seen = new Set((body.match(tagPattern) ?? []).map(tag => tag.toLowerCase()));
  const extra: string[] = [];
  for (const input of draft.tags ?? []) {
    const tag = input.trim().replace(/^#+/, '').trim();
    if (!tag) continue;
    if (!/^[\p{L}\p{M}\p{N}_]+$/u.test(tag)) return null;
    const label = `#${tag}`;
    if (!seen.has(label.toLowerCase())) extra.push(label);
    seen.add(label.toLowerCase());
  }
  const caption = [body, extra.join(' ')].filter(Boolean).join('\n\n');
  if ([...caption].length > 2200 || (caption.match(tagPattern)?.length ?? 0) > 30
    || (caption.match(/(?:^|[^\w.])@[\w.]+/g)?.length ?? 0) > 20) return null;
  return caption;
}

async function canPublish(conn: Connection): Promise<boolean> {
  if (conn.channelId !== 'instagram' || !conn.accessToken || conn.metadata?.permissionMode === 'read'
    || !socialConnectionUsable({ channel_id: conn.channelId, status: conn.status, access_token: conn.accessToken,
      external_id: conn.externalId, expires_at: conn.expiresAt })) return false;
  // Permissions or the Instagram account attached to a Page can change after OAuth.
  try { return (await verifyOAuthIdentity('instagram', conn.accessToken)).externalId === conn.externalId; }
  catch { return false; }
}

export const instagramAdapter: ChannelAdapter = {
  id: 'instagram',
  mode: 'auto',

  async connect(store: StoreContext, credentials): Promise<Connection> {
    // OAuth 콜백에서 받은 장기 토큰 + IG Business Account ID 저장
    const igUserId = credentials?.igUserId;
    const token = credentials?.accessToken;
    const connection: Connection = {
      channelId: 'instagram',
      storeId: store.storeId,
      status: 'connected',
      externalId: igUserId,
      accessToken: token,
      expiresAt: credentials?.expiresAt,
    };
    return await canPublish(connection) ? connection
      : { channelId: 'instagram', storeId: store.storeId, status: 'pending' };
  },

  async publish(conn: Connection, draft: DraftContent): Promise<PublishResult> {
    const image = draft.images?.[0]?.url;
    if (!image || draft.images?.length !== 1) return { mode: 'auto', ok: false, error: '이미지 한 장을 선택해주세요.' };
    try {
      const url = new URL(image);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
    } catch { return { mode: 'auto', ok: false, error: '이미지의 HTTPS 주소를 확인해주세요.' }; }
    const caption = imageCaption(draft);
    if (caption === null) return { mode: 'auto', ok: false, error: '본문 길이와 해시태그·멘션 형식 및 개수를 확인해주세요.' };
    if (!await canPublish(conn)) {
      return { mode: 'auto', ok: false, error: '인스타그램 계정과 게시 권한을 다시 확인해주세요.' };
    }

    const headers = { Authorization: `Bearer ${conn.accessToken}` };
    const request = async (path: string, body?: object) => {
      const response = await fetch(`${GRAPH}/${path}`, {
        method: body ? 'POST' : 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000),
        headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!data || data.error) throw new Error();
      return data;
    };
    let publishRequested = false;
    try {
      const created = await request(`${conn.externalId}/media`, { image_url: image, caption });
      if (typeof created.id !== 'string' || !idPattern.test(created.id)) throw new Error();
      // A transport failure after this point does not prove that no post was created.
      publishRequested = true;
      const pub = await request(`${conn.externalId}/media_publish`, { creation_id: created.id });
      if (typeof pub.id !== 'string' || !idPattern.test(pub.id)) throw new Error();
      const posted = await request(`${pub.id}?fields=id,permalink`);
      if (posted.id !== pub.id || typeof posted.permalink !== 'string'
        || !/^https:\/\/(?:www\.)?instagram\.com\/(?:p|reel)\/[A-Za-z0-9_-]+\/?$/.test(posted.permalink)) {
        throw new Error();
      }
      return { mode: 'auto', ok: true, externalUrl: posted.permalink };
    } catch {
      return publishRequested
        ? { mode: 'auto', ok: false, requiresReconciliation: true,
          error: '게시 결과나 주소를 확인하지 못했어요. 다시 게시하지 말고 인스타그램에서 먼저 확인해주세요.' }
        : { mode: 'auto', ok: false, error: '이미지 준비에 실패해 게시 요청을 보내지 않았어요.' };
    }
  },

  // Insights retrieval is not implemented. Do not advertise an empty result as metrics.
};
