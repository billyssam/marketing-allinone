import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { metaCallback, parseSignedRequest } from '../../shared/channels/meta-callback';
import { verifyMetaReceipt } from '../../shared/channels/meta-receipt';

const now = Date.now(), at = Math.floor(now / 1000), id = '9007199254740993';
const env = {
  THREADS_APP_ID: '100', THREADS_APP_SECRET: 'test-threads',
  FACEBOOK_APP_ID: '101', FACEBOOK_APP_SECRET: 'test-facebook',
  META_APP_ID: '102', META_APP_SECRET: 'test-instagram',
  NEXT_PUBLIC_APP_URL: 'https://test.invalid',
};
const claim = { algorithm: 'HMAC-SHA256', issued_at: at, user_id: id };
function sign(data: unknown, secret = env.THREADS_APP_SECRET) {
  const body = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)).toString('base64url');
  return createHmac('sha256', secret).update(body).digest('base64url') + '.' + body;
}
function form(value: string) {
  return new Request('https://example.invalid', { method: 'POST', body: new URLSearchParams({ signed_request: value }) });
}
const good = sign(claim);
function parse(raw: unknown) { return parseSignedRequest(raw, env.THREADS_APP_SECRET, '100', now); }

test('실제 검증 함수가 문자열 및 큰 정수 ID를 정확히 읽는다', () => {
  assert.deepEqual(parse(good), { id, at });
  assert.deepEqual(parse(sign(JSON.stringify(claim).replace('"' + id + '"', id))), { id, at });
  assert.deepEqual(parse(sign({ ...claim, app_id: 100, expires: at + 500 })), { id, at });
});
test('서명과 데이터 또는 앱이 다르거나 만료된 요청은 거부한다', () => {
  const bad = [null, {}, 22, '', 'a.', 'aa.bb', good + '.extra', sign(claim, 'different'),
    sign('null'), sign('not JSON'), sign({ ...claim, user_id: '1.1' }),
    sign({ ...claim, user_id: '' }), sign({ ...claim, user_id: { id } }),
    sign({ ...claim, algorithm: 'other' }), sign({ ...claim, algorithm: undefined }),
    sign({ ...claim, issued_at: undefined }), sign({ ...claim, issued_at: at + 600 }),
    sign({ ...claim, expires: at }), sign({ ...claim, app_id: '101' })];
  for (const raw of bad) assert.equal(parse(raw), null);
});

test('설정 누락·비정상 본문·중복 필드의 경우 DB를 열지 않는다', async () => {
  let reads = 0;
  const fail = () => { reads++; throw new Error(); };
  const request = (body: string, type = 'application/json') => new Request('https://test.invalid',
    { method: 'POST', body, headers: { 'content-type': type } });
  for (const req of [form('bad'), request('null'), request('{}'), request('{'), request('x'.repeat(17000)),
    request('signed_request=' + good + '&signed_request=' + good, 'application/x-www-form-urlencoded'),
    request(JSON.stringify({ signed_request: good }), 'text/plain')]) {
    assert.equal((await metaCallback(req, 'threads', 'deauthorize', fail, env)).status, 400);
  }
  assert.equal((await metaCallback(form(good), 'threads', 'data-deletion', fail, {})).status, 503);
  assert.equal((await metaCallback(form(good), 'facebook', 'deauthorize', fail, env)).status, 400);
  assert.equal(reads, 0);
});

// Use Supabase's real PostgREST builder, intercept every network request.
function fixture(opts: { legacy?: number; remaining?: number; writeError?: boolean; headError?: boolean } = {}) {
  const calls: { method: string; filter: URLSearchParams; body: Record<string, unknown> }[] = [];
  const db = createClient('https://db.invalid', 'fixture', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const url = new URL(String(input)), method = init?.method ?? '';
      assert.equal(url.pathname, '/rest/v1/channel_connections');
      const filter = url.searchParams;
      calls.push({ method, filter, body: init?.body ? JSON.parse(String(init.body)) : {} });
      if (method === 'HEAD') {
        const n = filter.has('or') ? opts.legacy : opts.remaining;
        return new Response(null, { status: opts.headError ? 403 : 200, headers: { 'content-range': '*/' + (n ?? 0) } });
      }
      assert.equal(method, 'PATCH');
      return opts.writeError ? Response.json({ message: 'hidden error' }, { status: 400 }) : new Response(null, { status: 204 });
    } },
  });
  return { calls, db: () => db };
}
test('Threads는 같은 앱과 승인 계정의 기존 연결만 해제하고 검증 뒤 확인 코드를 발급한다', async () => {
  const f = fixture();
  const resp = await metaCallback(form(good), 'threads', 'data-deletion', f.db, env);
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get('cache-control'), 'no-store');
  assert.deepEqual(f.calls.map(x => x.method), ['PATCH', 'HEAD', 'HEAD']);
  const { filter, body } = f.calls[0];
  assert.equal(filter.get('channel_id'), 'in.(threads)');
  assert.equal(filter.get('metadata->>metaAppId'), 'eq.100');
  assert.equal(filter.get('metadata->>metaAppUserId'), 'eq.' + id);
  const conditions = filter.getAll('or');
  assert.ok(conditions[1].includes('external_id.eq.' + id + ',and(status.eq.pending'));
  assert.ok(conditions[0].includes('metadata->>connectedAt.lt.' + new Date(at * 1000).toISOString()));
  assert.ok(conditions[0].includes('metadata->>grantAttempt.not.is.null'));
  assert.equal(f.calls[2].filter.get('metadata->>connectedAt'), 'lt.' + new Date((at + 1) * 1000).toISOString());
  assert.equal(f.calls[1].filter.getAll('or').length, 4);
  assert.deepEqual(body, { status: 'pending', access_token: null, refresh_token: null, external_id: null,
    expires_at: null, scopes: null, metadata: { disconnectedAt: new Date(at * 1000 + 999).toISOString() } });
  const result = await resp.json();
  const url = new URL(result.url);
  assert.equal(url.origin, env.NEXT_PUBLIC_APP_URL);
  assert.equal(url.pathname, '/legal/data-deletion');
  assert.equal(url.searchParams.get('code'), result.confirmation_code);
  assert.ok(!result.url.includes(id));
  assert.equal(verifyMetaReceipt(result.confirmation_code, { threads: env.THREADS_APP_SECRET })?.kind, 'threads');
});
test('Facebook 로그인 권한은 같은 앱을 명시한 Instagram에만 함께 적용한다', async () => {
  for (const shared of [false, true]) {
    const f = fixture(), config = shared ? { ...env, META_APP_ID: env.FACEBOOK_APP_ID,
      META_APP_SECRET: env.FACEBOOK_APP_SECRET } : env;
    const request = new Request('https://test.invalid', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signed_request: sign(claim, config.FACEBOOK_APP_SECRET) }) });
    const result = await metaCallback(request, 'facebook', 'deauthorize', f.db, config);
    assert.deepEqual(await result.json(), { success: true });
    assert.equal(f.calls[0].filter.get('channel_id'), shared ? 'in.(facebook,instagram)' : 'in.(facebook)');
    assert.equal(f.calls[0].filter.get('metadata->>metaAppUserId'), 'eq.' + id);
    assert.equal(f.calls[0].filter.has('external_id'), false);
  }
});
test('Instagram은 다른 앱의 연결을 건드리지 않으며 중복 요청도 같은 조건으로 처리한다', async () => {
  const f = fixture();
  for (let i = 0; i < 2; i++) {
    const response = await metaCallback(form(sign(claim, env.META_APP_SECRET)), 'meta', 'data-deletion', f.db, env);
    assert.equal(response.status, 200);
    assert.equal(f.calls[i * 3].filter.get('channel_id'), 'in.(instagram)');
    assert.equal(f.calls[i * 3].filter.get('metadata->>metaAppId'), 'eq.102');
  }
});
test('매핑 누락·저장 실패·처리 미확인에는 완료 증빙을 발급하지 않는다', async () => {
  for (const opts of [{ legacy: 1 }, { writeError: true }, { remaining: 1 }, { headError: true }]) {
    const f = fixture(opts);
    const result = await metaCallback(form(good), 'threads', 'data-deletion', f.db, env);
    assert.equal(result.status, opts.legacy || opts.remaining ? 409 : 503);
    assert.doesNotMatch(await result.text(), /confirmation_code|hidden error/);
    if (opts.legacy || opts.headError) {
      assert.equal(f.calls.length, 2);
      assert.equal(f.calls[0].method, 'PATCH');
    }
  }
});

test('서로 다른 앱이 같은 비밀값을 사용하면 DB에 접근하지 않는다', async () => {
  const f = fixture();
  const r = await metaCallback(form(good), 'threads', 'deauthorize', f.db,
    { ...env, META_APP_SECRET: env.THREADS_APP_SECRET });
  assert.equal(r.status, 503);
  assert.equal(f.calls.length, 0);
});
