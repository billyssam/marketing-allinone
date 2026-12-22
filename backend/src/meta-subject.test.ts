import { test } from 'node:test';
import assert from 'node:assert/strict';
import { metaSubject } from '../../shared/channels/meta-subject.js';
import { FACEBOOK_GRAPH_BASE, THREADS_GRAPH_BASE } from '../../shared/channels/oauth-config.js';
import { threadsIdentity, verifyFacebookPage } from '../../shared/channels/social-oauth.js';

const ownerId = '9007199254740993123';
const page = { id: '11', name: 'Fixture', accessToken: 'fixture-page' };
const login = { channel: 'facebook' as const, clientId: '101', userAccessToken: 'fixture-person', targetId: page.id };

test('Facebook and Instagram use the personal bearer, scoped to the correct app, separate from the channel target', async () => {
  const calls: string[] = [];
  const provider: typeof fetch = async (url, init) => {
    assert.equal(String(url), `${FACEBOOK_GRAPH_BASE}/me?fields=id`);
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-store');
    assert.ok(init?.signal);
    const auth = new Headers(init.headers).get('authorization')!;
    calls.push(auth);
    return Response.json({ id: auth === 'Bearer fixture-page' ? page.id : ownerId, access_token: 'discard' });
  };
  await verifyFacebookPage(page, provider);
  assert.deepEqual(await metaSubject(login, provider), { metaAppId: '101', metaAppUserId: ownerId });
  assert.deepEqual(await metaSubject({ ...login, channel: 'instagram', clientId: '102', targetId: '22' }, provider),
    { metaAppId: '102', metaAppUserId: ownerId });
  assert.deepEqual(calls, ['Bearer fixture-page', 'Bearer fixture-person', 'Bearer fixture-person']);
  await assert.rejects(metaSubject({ ...login, userAccessToken: page.accessToken }, provider));
});

test('Threads reuses the exact verified profile ID without contacting Facebook', async () => {
  const identity = await threadsIdentity('fixture-threads', ownerId, async url => {
    assert.equal(String(url), `${THREADS_GRAPH_BASE}/me?fields=id,username`);
    return new Response(`{"id":${ownerId}}`);
  });
  const args = { channel: 'threads' as const, clientId: '103', verifiedExternalId: identity.externalId };
  const noFetch: typeof fetch = async () => { throw new Error('unexpected fetch'); };
  assert.deepEqual(await metaSubject(args, noFetch), { metaAppId: '103', metaAppUserId: ownerId });
  await assert.rejects(metaSubject({ ...args, verifiedExternalId: '1e2' }, noFetch));
  await assert.rejects(metaSubject({ ...args, clientId: '' }, noFetch));
});

test('Meta lookup fails closed on invalid identities and redacts body and transport failures', async () => {
  const failures: (typeof fetch)[] = [
    async () => Response.json({ id: ownerId }, { status: 403 }),
    async () => Response.json({ error: 'private-provider-body', id: ownerId }),
    async () => new Response('private-invalid-json'),
    async () => { throw new Error(login.userAccessToken); },
    ...[null, 123, '', '0', '11 ', '1e2', page.id].map(id => async () => Response.json({ id })),
  ];
  for (const provider of failures) {
    await assert.rejects(metaSubject(login, provider), { message: '앱 사용자 식별자를 확인하지 못했습니다.' });
  }
});
