import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { saveMetaConnection } from '../../shared/channels/save-meta-connection';

const issued = Date.now() - 5000;
const row = {
  store_id: 'owner-store', channel_id: 'threads', status: 'connected', external_id: '700',
  expires_at: new Date(issued + 600000).toISOString(), access_token: 'fixture-only', refresh_token: null,
  metadata: { identityVerified: true, connectedAt: new Date(issued).toISOString(),
    metaAppUserId: '700', metaAppId: '100', tokenIssuedAt: issued },
};
const empty = { id: 'connection', status: 'pending', metadata: {}, external_id: null };
const previous = { ...row, id: empty.id,
  metadata: { ...row.metadata, connectedAt: new Date(issued - 10000).toISOString() } };

// A local PostgREST stand-in applies the compare-and-set filters emitted by supabase-js.
function fixture(initial: any) {
  let state = initial;
  const calls: string[] = [];
  const db = createClient('https://unit.invalid', 'fixture', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const u = new URL(String(input)), method = init!.method!;
      calls.push(method);
      assert.equal(u.pathname, '/rest/v1/channel_connections');
      if (method === 'GET') return Response.json(state ? [state] : []);
      const data = init?.body ? JSON.parse(String(init.body)) : {};
      if (method === 'POST') {
        if (state) return new Response(null, { status: 409 });
        state = { ...empty, ...data };
        return Response.json(state);
      }
      for (const [key, condition] of u.searchParams) {
        if (!condition.startsWith('eq.')) continue;
        const value = key.startsWith('metadata->>') ? state?.metadata?.[key.slice(11)] : state?.[key];
        if (value !== condition.slice(3)) return Response.json([]);
      }
      if (state?.metadata?.disconnectedAt && data.metadata?.grantAttempt) {
        const bound = u.searchParams.getAll('or').find(x => x.includes('disconnectedAt.lt.'));
        if (bound && state.metadata.disconnectedAt >= data.metadata.connectedAt) return Response.json([]);
      }
      state = method === 'DELETE' ? null : { ...state, ...data };
      return Response.json(state ? [state] : []);
    } },
  });
  return { db, calls, current: () => state, replace: (v: any) => { state = v; } };
}
const selected = { ...empty, store_id: row.store_id, channel_id: row.channel_id };

test('최초 연결과 선택 상태 모두 승인 재확인이 끝나기 전까지 토큰을 저장하지 않는다', async () => {
  for (const initial of [null, selected]) {
    const f = fixture(initial);
    let checks = 0;
    const ok = await saveMetaConnection(f.db, row, async () => {
      checks++;
      assert.equal(f.current().access_token, undefined);
      assert.equal(f.current().metadata.metaAppUserId, row.metadata.metaAppUserId);
      assert.ok(f.current().metadata.grantAttempt);
      return true;
    });
    assert.equal(ok, true);
    assert.equal(checks, 1);
    assert.equal(f.current().metadata.grantAttempt, undefined);
    assert.equal(f.current().access_token, row.access_token);
  }
});
test('승인 확인 도중 철회되거나 다른 연결이 저장되면 이전 요청으로 복구하지 않는다', async () => {
  for (const initial of [null, selected, previous]) {
    for (const change of [null, { ...selected, metadata: { disconnectedAt: new Date().toISOString() } },
      { ...previous, metadata: { ...previous.metadata, connectedAt: new Date().toISOString() } }]) {
      const f = fixture(initial);
      assert.equal(await saveMetaConnection(f.db, row, async () => { f.replace(change); return true; }), false);
      assert.deepEqual(f.current(), change);
    }
  }
});
test('재확인이 거부되면 자신의 예약만 정리하고 기존 선택과 연결을 보존한다', async () => {
  for (const initial of [null, selected, previous]) {
    const f = fixture(initial);
    assert.equal(await saveMetaConnection(f.db, row, async () => { throw new Error('denied'); }), false);
    assert.deepEqual(f.current(), initial);
  }
});
test('다른 계정과 새 연결, 철회 이후 만료된 인증 결과는 덮어쓰지 않는다', async () => {
  for (const initial of [
    { ...previous, metadata: { ...previous.metadata, metaAppUserId: '22' } },
    { ...previous, metadata: { ...previous.metadata, metaAppId: '22' } },
    { ...previous, metadata: row.metadata },
    { ...selected, metadata: { disconnectedAt: new Date().toISOString() } },
  ]) {
    const f = fixture(initial);
    assert.equal(await saveMetaConnection(f.db, row, async () => true), false);
    assert.deepEqual(f.current(), initial);
  }
});
test('기존 연결의 동일 사용자 재승인은 최신 권한으로 교체한다', async () => {
  const f = fixture(previous);
  assert.equal(await saveMetaConnection(f.db, row, async () => true), true);
  assert.deepEqual(f.current().metadata, row.metadata);
  assert.deepEqual(f.calls, ['GET', 'PATCH']);
});
