import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { addDraftSelections, removeDraftSelections, validateChannelKey } from '../../shared/channel-selection.js';
import { saveVerifiedConnection } from '../../shared/channels/save-connection.js';

function fixture(responses: (object | number)[]) {
  const calls: Request[] = [];
  const db = createClient('https://fixture.invalid', 'test-only', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (url, init) => {
      calls.push(new Request(url, init));
      const result = responses.shift();
      assert.notEqual(result, undefined);
      return typeof result === 'number' ? Response.json({ message: 'denied' }, { status: result }) : Response.json(result);
    } },
  });
  return { db, calls };
}

test('OAuth success requires a receipt for the same store, channel, status, account and exact expiry', async () => {
  const row = { store_id: 'store', channel_id: 'threads', status: 'connected', external_id: '123',
    expires_at: new Date(Date.now() + 60000).toISOString(), access_token: 'test-only', refresh_token: null,
    metadata: { identityVerified: true } };
  for (const change of [{ store_id: 'other' }, { channel_id: 'instagram' }, { external_id: '234' },
    { status: 'pending' }, { expires_at: null }]) {
    assert.equal(await saveVerifiedConnection(fixture([{ ...row, ...change }]).db, row), false);
  }
  assert.equal(await saveVerifiedConnection(fixture([403]).db, row), false);
  const { db, calls } = fixture([{ ...row, expires_at: row.expires_at.replace('Z', '+00:00') }]);
  assert.equal(await saveVerifiedConnection(db, row), true);
  assert.doesNotMatch(calls[0].url, /token|test-only/);
  assert.equal(await saveVerifiedConnection(db, { ...row, metadata: {} }), false);
  assert.equal(calls.length, 1);
});

test('draft selection retry ignores existing credentials and checks the entire requested set', async () => {
  const { db, calls } = fixture([[], [{ channel_id: 'instagram' }, { channel_id: 'facebook' }]]);
  assert.equal(await addDraftSelections(db, 'A', ['instagram', 'instagram', 'facebook']), true);
  assert.equal(calls.length, 2);
  assert.match(calls[0].headers.get('prefer')!, /resolution=ignore-duplicates/);
  assert.deepEqual(await calls[0].json(), ['instagram', 'facebook'].map(channel_id => ({ channel_id, store_id: 'A', status: 'pending' })));
  assert.equal(new URL(calls[1].url).searchParams.get('store_id'), 'eq.A');
  assert.equal(calls[1].method, 'GET');
  for (const res of [[], [{ channel_id: 'facebook' }], 403]) {
    assert.equal(await addDraftSelections(fixture([[], res]).db, 'A', ['instagram', 'facebook']), false);
  }
});

test('switch-off performs a guarded DELETE that cannot remove an account connected concurrently', async () => {
  const { db, calls } = fixture([[], [{ channel_id: 'threads' }]]);
  assert.equal(await removeDraftSelections(db, 'A', ['threads']), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'DELETE');
  const query = new URL(calls[0].url).searchParams;
  assert.equal(query.get('store_id'), 'eq.A');
  assert.equal(query.get('status'), 'eq.pending');
  assert.equal(query.get('channel_id'), 'in.(threads)');
  for (const name of ['access_token', 'refresh_token', 'external_id']) assert.equal(query.get(name), 'is.null');
  assert.equal(await removeDraftSelections(db, 'A', ['threads']), true);
});

test('the anchor channel and key integrations cannot be deleted by a draft switch', async () => {
  const { db, calls } = fixture([]);
  assert.equal(await removeDraftSelections(db, 'A', ['naver_blog']), false);
  assert.equal(await removeDraftSelections(db, 'A', ['smartstore']), false);
  assert.equal(await addDraftSelections(db, 'A', ['smartstore']), false);
  assert.equal(calls.length, 0);
});

test('key form rejects extra, inherited, blank, malformed or not yet enabled fields', () => {
  const shape = { clientId: 'example', clientSecret: 'test-only' };
  for (const value of [null, [], {}, { ...shape, extra: 'x' }, { ...shape, clientId: ' ' },
    { ...shape, clientSecret: 'x\ry' }, Object.create(shape)]) assert.equal(validateChannelKey('smartstore', value, []), null);
  assert.equal(validateChannelKey('constructor', shape, []), null);
  assert.equal(validateChannelKey('facebook', shape, []), null);
  assert.deepEqual(validateChannelKey('smartstore', { ...shape, clientId: ' example ' }, []), shape);
  assert.equal(validateChannelKey('kakao_alimtalk', { kakaoChannelId: '@demo' }, []), null);
  assert.deepEqual(validateChannelKey('kakao_alimtalk', { kakaoChannelId: '@demo' }, ['ALIGO_API_KEY']), { kakaoChannelId: '@demo' });
});
