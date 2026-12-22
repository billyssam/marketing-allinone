import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { issueMetaReceipt } from './meta-receipt';

type Kind = 'meta' | 'facebook' | 'threads';
type Action = 'deauthorize' | 'data-deletion';
type Env = Record<string, string | undefined>;
type Subject = { id: string; at: number };
const MAX = 16_384;
const digits = /^[1-9]\d{0,30}$/;
const prefix = { meta: 'META', facebook: 'FACEBOOK', threads: 'THREADS' } as const;
const response = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });

/** Verify the original encoded bytes before inspecting any identifiers. */
export function parseSignedRequest(input: unknown, secret: string, appId: string, now: number): Subject | null {
  if (!secret || !digits.test(appId) || typeof input !== 'string' || input.length > MAX) return null;
  const match = /^([A-Za-z0-9_-]{43}=?)[.]([A-Za-z0-9_-]+={0,2})$/.exec(input);
  if (!match) return null;
  const [, sig, encoded] = match;
  const bytes = Buffer.from(sig, 'base64url');
  const expected = createHmac('sha256', secret).update(encoded).digest();
  if (bytes.length !== expected.length || !timingSafeEqual(bytes, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'),
      (name: string, value: unknown, ctx?: { source?: string }) => {
        if ((name === 'user_id' || name === 'app_id') && typeof value === 'number') {
          return ctx?.source ?? (Number.isSafeInteger(value) ? String(value) : null);
        }
        return value;
      });
    if (!data || typeof data.algorithm !== 'string' || data.algorithm.toUpperCase() !== 'HMAC-SHA256'
      || typeof data.user_id !== 'string' || !digits.test(data.user_id)
      || ('app_id' in data && data.app_id !== appId)) return null;
    const at = data.issued_at, seconds = Math.floor(now / 1000);
    if (!Number.isSafeInteger(at) || at <= 0 || at > seconds + 60) return null;
    if (data.expires !== undefined && data.expires !== 0
      && (!Number.isSafeInteger(data.expires) || data.expires <= seconds || data.expires <= at)) return null;
    return { id: data.user_id, at };
  } catch { return null; }
}

async function signedField(req: Request): Promise<unknown> {
  const type = req.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!req.body || Number(req.headers.get('content-length')) > MAX
    || (type !== 'application/json' && type !== 'application/x-www-form-urlencoded')) return null;
  const reader = req.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (type === 'application/json') return JSON.parse(raw)?.signed_request;
  const fields = new URLSearchParams(raw).getAll('signed_request');
  return fields.length === 1 ? fields[0] : null;
}

// Facebook Login can authorize both a page and an Instagram professional profile.
// Only identical configured app credentials share a Facebook Login subject.
// Threads uses a different namespace, even when managed in the same developer app.
function channelScope(kind: Kind, appId: string, secret: string, env: Env) {
  if (kind === 'threads') return ['threads'];
  const channels = [kind === 'meta' ? 'instagram' : 'facebook'];
  const other = kind === 'meta' ? 'FACEBOOK' : 'META';
  if (env[other + '_APP_ID'] === appId && env[other + '_APP_SECRET'] === secret) {
    channels.push(kind === 'meta' ? 'facebook' : 'instagram');
  }
  return channels;
}

async function clearGrant(db: SupabaseClient, channels: string[], appId: string, subject: Subject) {
  // Provider timestamps have second precision. Do not guess the order of
  // callbacks and reconnections in the same second. Flag ties for review.
  const before = new Date(subject.at * 1000).toISOString();
  const after = new Date((subject.at + 1) * 1000).toISOString();
  const table = () => db.from('channel_connections');
  // The write itself is conditional. A late callback cannot erase a newer grant.
  // Preserve the owner's channel selection and drafts, clear provider data only.
  let update = table().update({ status: 'pending', access_token: null, refresh_token: null,
    external_id: null, expires_at: null, scopes: null, metadata: { disconnectedAt: new Date(subject.at * 1000 + 999).toISOString() } })
    .in('channel_id', channels).eq('metadata->>metaAppId', appId)
    .eq('metadata->>metaAppUserId', subject.id)
    .or('metadata->>connectedAt.lt.' + before +
      ',and(metadata->>grantAttempt.not.is.null,metadata->>connectedAt.lt.' + after + ')');
  if (channels[0] === 'threads') update = update.or(
    'external_id.eq.' + subject.id + ',and(status.eq.pending,external_id.is.null,metadata->>grantAttempt.not.is.null)');
  const result = await update;
  if (result.error) throw new Error('cleanup_failed');
  // A legacy row unrelated to this login must not prevent revoking known grants.
  // No guessing from a Page ID or business account ID when old connections lack a subject.
  let check = table().select('id', { head: true, count: 'exact' })
    .in('channel_id', channels)
    .or('status.eq.connected,access_token.not.is.null,refresh_token.not.is.null,external_id.not.is.null')
    .or('metadata->>metaAppId.is.null,metadata->>metaAppId.eq.' + appId)
    .or('metadata->>metaAppUserId.is.null,metadata->>metaAppUserId.eq.' + subject.id)
    .or('metadata->>metaAppId.is.null,metadata->>metaAppUserId.is.null,metadata->>connectedAt.is.null');
  if (channels[0] === 'threads') check = check.eq('external_id', subject.id);
  const legacy = await check;
  if (legacy.error || legacy.count == null) throw new Error('mapping_check_failed');
  if (legacy.count) return false;
  const left = await table().select('id', { head: true, count: 'exact' })
    .in('channel_id', channels).eq('metadata->>metaAppId', appId)
    .eq('metadata->>metaAppUserId', subject.id).lt('metadata->>connectedAt', after);
  if (left.error || left.count == null) throw new Error('verification_failed');
  return left.count === 0;
}

export async function metaCallback(req: Request, kind: Kind, action: Action, client: () => SupabaseClient,
  env: Env = process.env, now = Date.now()): Promise<Response> {
  const secret = env[prefix[kind] + '_APP_SECRET'], appId = env[prefix[kind] + '_APP_ID'];
  if (!secret?.trim() || !appId || !digits.test(appId)) return response(503, { error: 'not_configured' });
  // A partially copied credential pair can make a callback ambiguous.
  for (const peer of Object.values(prefix)) {
    if (peer === prefix[kind]) continue;
    const sameId = env[peer + '_APP_ID'] === appId;
    const sameSecret = env[peer + '_APP_SECRET'] === secret;
    if (sameId !== sameSecret || (sameSecret && (kind === 'threads' || peer === 'THREADS'))) {
      return response(503, { error: 'ambiguous_configuration' });
    }
  }
  const input = await signedField(req).catch(() => null);
  const subject = parseSignedRequest(input, secret, appId, now);
  if (!subject) return response(400, { error: 'invalid_signed_request' });
  try {
    const base = new URL(env.NEXT_PUBLIC_APP_URL || 'https://marketing-allinone.vercel.app');
    if (base.protocol !== 'https:' || base.username || base.password) throw new Error('invalid_origin');
    const channels = channelScope(kind, appId, secret, env);
    if (!await clearGrant(client(), channels, appId, subject)) {
      return response(409, { error: 'identity_mapping_required' });
    }
    if (action === 'deauthorize') return response(200, { success: true });
    const code = issueMetaReceipt(kind, secret);
    const url = new URL('/legal/data-deletion', base);
    url.searchParams.set('code', code);
    return response(200, { url: url.href, confirmation_code: code });
  } catch {
    return response(503, { error: 'cleanup_not_confirmed' });
  }
}
