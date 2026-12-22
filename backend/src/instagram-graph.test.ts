import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Connection } from '../../shared/channels/adapter.js';
import { OAUTH_CONFIG, buildAuthUrl } from '../../shared/channels/oauth-config.js';
import { verifyOAuthIdentity } from '../../shared/channels/oauth-identity.js';
import { exchangeSocialCode, socialConnectionUsable } from '../../shared/channels/social-oauth.js';
import { instagramAdapter } from './channels/instagram.js';

const permissions = ['instagram_basic', 'instagram_content_publish', 'pages_show_list', 'pages_read_engagement'];
const granted = { data: permissions.map(permission => ({ permission, status: 'granted' })) };
const page = { id: '91', tasks: ['CREATE_CONTENT'], instagram_business_account: { id: '123' } };
const pages = { data: [page] };
const conn: Connection = { channelId: 'instagram', storeId: 'qa', externalId: '123', status: 'connected',
  accessToken: 'owner-token', expiresAt: new Date(Date.now() + 3600000).toISOString() };
const image = { url: 'https://example.com/qa.jpg' };
const draft = { images: [image], bodyPlain: '안내 #서울역 #Coffee', tags: ['서울', '서울역', '#서울', 'coffee'] };
const proof = { id: '222', permalink: 'https://www.instagram.com/p/official_code-1/' };

function provider(...responses: unknown[]) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    calls.push({ url: new URL(String(input)), init });
    const result = responses.shift();
    if (result instanceof Error) throw result;
    return Response.json(result);
  };
  return { fetcher, calls };
}

test('Instagram Facebook Login uses one supported version, documented scopes and long-lived token', async () => {
  const cfg = OAUTH_CONFIG.instagram!;
  const auth = new URL(buildAuthUrl({ cfg, channel: 'instagram', clientId: 'ig-app', origin: 'https://example.com', state: 'qa-state' }));
  assert.equal(auth.origin + auth.pathname, 'https://www.facebook.com/v26.0/dialog/oauth');
  assert.deepEqual(auth.searchParams.get('scope')?.split(','), permissions);
  assert.equal(cfg.tokenUrl, 'https://graph.facebook.com/v26.0/oauth/access_token');
  const mock = provider({ access_token: 'short' }, { access_token: 'long', expires_in: 5184000 });
  const token = await exchangeSocialCode('instagram', cfg, { clientId: 'ig-app', secret: 'qa-secret',
    code: 'qa', redirectUri: auth.searchParams.get('redirect_uri')! }, mock.fetcher);
  assert.equal(token.accessToken, 'long');
  assert.equal(mock.calls.length, 2);
  assert.equal(mock.calls[0].url.href, cfg.tokenUrl);
  assert.equal(mock.calls[1].url.pathname, '/v26.0/oauth/access_token');
  assert.equal(mock.calls[1].url.searchParams.get('grant_type'), 'fb_exchange_token');
  assert.equal(mock.calls[1].url.searchParams.get('client_id'), 'ig-app');
});

test('Instagram requires posting task, all grants and a single unambiguous account', async () => {
  for (const omitted of permissions) {
    const mock = provider({ data: granted.data.filter(item => item.permission !== omitted) }, pages);
    await assert.rejects(verifyOAuthIdentity('instagram', 'owner-token', mock.fetcher));
    assert.equal(mock.calls.length, 1);
  }
  for (const response of [
    { data: [{ ...page, tasks: ['ANALYZE'] }] }, { data: [{ ...page, tasks: undefined }] },
    { data: [page, { tasks: [], instagram_business_account: { id: '999' } }] },
    { data: [page], paging: { next: 'https://example.invalid/' } },
    { data: [{ ...page, instagram_business_account: { id: 'invalid' } }] },
  ]) {
    const mock = provider(granted, response);
    await assert.rejects(verifyOAuthIdentity('instagram', 'owner-token', mock.fetcher));
    assert.equal(mock.calls.length, 2);
  }
});

test('Unusable connections and unsupported images or captions never reach Meta', async (t) => {
  const mock = provider();
  t.mock.method(globalThis, 'fetch', mock.fetcher);
  for (const input of [
    { ...conn, status: 'pending' }, { ...conn, channelId: 'facebook' }, { ...conn, accessToken: ' ' },
    { ...conn, metadata: { permissionMode: 'read' } }, { ...conn, externalId: 'invalid' },
    { ...conn, expiresAt: undefined }, { ...conn, expiresAt: new Date(0).toISOString() },
  ] as Connection[]) assert.equal((await instagramAdapter.publish(input, draft)).ok, false);
  for (const input of [
    { images: [image, image] }, { images: [{ url: 'http://example.com/qa.jpg' }] },
    { images: [image], bodyPlain: '가'.repeat(2201) },
    { images: [image], bodyPlain: '가'.repeat(2200), tags: ['커피'] },
    { images: [image], bodyPlain: '#tag '.repeat(31) }, { images: [image], bodyPlain: '@name '.repeat(21) },
  ]) assert.equal((await instagramAdapter.publish(conn, input)).ok, false);
  assert.equal(mock.calls.length, 0);
  assert.equal(instagramAdapter.fetchMetrics, undefined);
});

test('Identity drift never posts to a different Instagram account', async (t) => {
  const mock = provider(granted, pages);
  t.mock.method(globalThis, 'fetch', mock.fetcher);
  const result = await instagramAdapter.publish({ ...conn, externalId: '456' }, draft);
  assert.equal(result.ok, false);
  assert.equal(mock.calls.length, 2);
  assert.ok(mock.calls.every(call => !call.init.body));
});

test('Publication matches account, media and exact permalink without duplicate hashtags', async (t) => {
  const mock = provider(granted, pages, { id: '111' }, { id: '222' }, proof);
  t.mock.method(globalThis, 'fetch', mock.fetcher);
  const result = await instagramAdapter.publish(conn, draft);
  assert.deepEqual(result, { mode: 'auto', ok: true, externalUrl: proof.permalink });
  assert.deepEqual(mock.calls.map(call => call.url.pathname), [
    '/v26.0/me/permissions', '/v26.0/me/accounts', '/v26.0/123/media', '/v26.0/123/media_publish', '/v26.0/222',
  ]);
  for (const { url, init } of mock.calls) {
    assert.equal(url.origin, 'https://graph.facebook.com');
    assert.equal(url.href.includes('owner-token'), false);
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer owner-token');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.ok(init.signal);
  }
  assert.equal(mock.calls[1].url.searchParams.get('fields'), 'id,instagram_business_account,tasks');
  assert.equal(JSON.parse(String(mock.calls[2].init.body)).caption, '안내 #서울역 #Coffee\n\n#서울');
  assert.equal(mock.calls[4].url.searchParams.get('fields'), 'id,permalink');
});

test('Lost publication response or wrong proof requires reconciliation without another publish POST', async (t) => {
  for (const replies of [
    [new Error('private provider detail')], [{ id: '222' }, { ...proof, id: 'wrong' }],
    [{ id: '222' }, { ...proof, permalink: proof.permalink + 'unexpected/path' }],
    [{ id: '222' }, new Error('private provider detail')],
  ]) {
    const mock = provider(granted, pages, { id: '111' }, ...replies);
    const request = t.mock.method(globalThis, 'fetch', mock.fetcher);
    const result = await instagramAdapter.publish(conn, draft);
    request.mock.restore();
    assert.equal(result.ok, false);
    assert.equal(result.requiresReconciliation, true);
    assert.equal(result.externalUrl, undefined);
    assert.ok(!JSON.stringify(result).includes('private provider detail'));
    assert.equal(mock.calls.filter(call => call.url.pathname.endsWith('/media_publish')).length, 1);
  }
});

test('Google Business locations and Meta accounts respect channel-specific ID formats', () => {
  const row = { status: 'connected', access_token: 'token', external_id: 'locations/123', expires_at: conn.expiresAt };
  assert.equal(socialConnectionUsable({ ...row, channel_id: 'google_business' }), true);
  assert.equal(socialConnectionUsable({ ...row, channel_id: 'instagram' }), false);
  assert.equal(socialConnectionUsable({ ...row, channel_id: 'google_business', external_id: '123' }), false);
});
