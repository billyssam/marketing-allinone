import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { morningDrafts, morningReadiness, morningSender, morningTargets, morningWindow } from './morning-delivery.js';
import { pushToOwner, ALREADY_ACCEPTED, type PushSub } from './push.js';

const store = { id: 'shop', owner_id: 'owner' };
const day = '2026-12-22';
const payload = { title: 'Test', body: 'private example' };
const keys = { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') };
const devices = ['first','second'].map(id => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/' + id, keys }));

function mockDb() {
  const records = new Map<string, Record<string, any>>();
  const flags = { insertFailed: false, updateMissing: false, missingClaim: false, database404: false };
  const db = {
    auth: { admin: { getUserById: async () => ({ data: { user: { id: 'owner', user_metadata: { push_subs: devices } } } }) } },
    from(table: string) {
      assert.equal(table, 'activity_log');
      const filters: [string, string][] = [];
      let operation = 'read';
      let patch = {};
      const query = {
        insert(row: Record<string, any>) {
          return { select: () => ({ maybeSingle: async () => {
            if (flags.database404) throw { statusCode: 404 };
            if (flags.insertFailed) return { error: { code: 'other' } };
            if (records.has(row.id)) return { error: { code: '23505' } };
            records.set(row.id, row);
            return { error: null, data: flags.missingClaim ? null : { id: row.id } };
          } }) };
        },
        eq(field: string, value: string) { filters.push([field, value]); return query; },
        delete() { operation = 'delete'; return query; },
        update(values: object) { operation = 'update'; patch = values; return query; },
        select() { return query; },
        maybeSingle() { return Promise.resolve(execute()); },
        then(done: (v: unknown) => void) { done(execute()); },
      };
      function execute() {
        const row = [...records.values()].find(r => filters.every(([field, value]) =>
          (field.startsWith('detail->>') ? r.detail[field.slice(9)] : r[field]) === value));
        if (!row || (operation === 'update' && flags.updateMissing)) return { data: null };
        if (operation === 'delete') records.delete(row.id);
        if (operation === 'update') Object.assign(row, patch);
        return { data: row, error: null };
      }
      return query;
    },
  } as unknown as SupabaseClient;
  return { db, flags, records };
}

test('KST 자정과 실제 초안 채널만 집계한다', () => {
  assert.deepEqual(morningWindow(Date.parse('2026-12-21T15:00:00Z')),
    { day, from: '2026-12-21T15:00:00.000Z', until: '2026-12-22T15:00:00.000Z' });
  assert.equal(morningWindow(Date.parse('2026-12-21T14:59:59.999Z')).day, '2026-12-21');
  const draft = (channel: string) => ({ channel, status: 'draft', body_plain: '테스트 본문', metadata: { reviewRequired: false } });
  assert.deepEqual(morningReadiness([draft('instagram'), draft('instagram')]), { ready: 0, held: 0, duplicates: 1 });
  assert.equal(morningReadiness([draft('blog'), draft('google_gbp')]).ready, 2);
  assert.deepEqual(morningReadiness([
    draft('instagram'), { ...draft('blog'), status: 'published' }, { ...draft('facebook'), body_plain: '  ' },
    { ...draft('threads'), metadata: { reviewRequired: true } }, { ...draft('google_gbp'), body_plain: null },
  ]), { ready: 1, held: 3, duplicates: 0 });
});
test('아침 작업 재실행 시 이미 접수된 기기를 제외하고 명시적으로 거절된 기기만 재시도', async () => {
  const { db, records } = mockDb();
  const calls: string[] = [];
  const send = morningSender(db, store, day, async sub => {
    calls.push(sub.endpoint);
    if (calls.length === 2) throw { statusCode: 503 };
  });
  assert.deepEqual(await pushToOwner(db, store.owner_id, payload, send), { sent: 1, failed: 1, gone: 0 });
  assert.deepEqual(await pushToOwner(db, store.owner_id, payload, send), { sent: 1, failed: 0, gone: 0, alreadyAccepted: 1 });
  assert.deepEqual(calls, [devices[0].endpoint, devices[1].endpoint, devices[1].endpoint]);
  const logged = JSON.stringify([...records.values()]);
  for (const secret of [keys.auth, keys.p256dh, 'googleapis', payload.body]) assert.equal(logged.includes(secret), false);
});
test('동시 시도는 하나만 발송하고 날짜·매장별 분리', async () => {
  const { db } = mockDb();
  let calls = 0;
  const send = async (_: PushSub) => { calls++; };
  const first = morningSender(db, store, day, send);
  await Promise.allSettled([first(devices[0], ''), first(devices[0], '')]);
  assert.equal(calls, 1);
  assert.equal(await first(devices[0], ''), ALREADY_ACCEPTED);
  await morningSender(db, { ...store, id: 'other' }, day, send)(devices[0], '');
  await morningSender(db, store, '2026-12-23', send)(devices[0], '');
  assert.equal(calls, 3);
});
test('알림 기록 실패 시 발송을 중단하고 접수 불명은 중복 시도하지 않는다', async () => {
  for (const mode of ['write', 'timeout', 'commit']) {
    const { db, flags } = mockDb();
    let calls = 0;
    flags.insertFailed = mode === 'write';
    flags.updateMissing = mode === 'commit';
    const send = morningSender(db, store, day, async () => { calls++; if (mode === 'timeout') throw new Error('timeout'); });
    await assert.rejects(send(devices[0], ''));
    await assert.rejects(send(devices[0], ''));
    assert.equal(calls, mode === 'write' ? 0 : 1);
  }
});

test('발송 기록 조회 404·빈 응답은 기기 만료가 아니며 실제 발송도 하지 않는다', async () => {
  for (const mode of ['database404', 'missingClaim'] as const) {
    const { db, flags } = mockDb();
    flags[mode] = true;
    let attempts = 0;
    const send = morningSender(db, store, day, async () => { attempts++; });
    assert.deepEqual(await pushToOwner(db, store.owner_id, payload, send),
      { sent: 0, gone: 0, failed: 2, ambiguous: 2 });
    assert.equal(attempts, 0);
  }
});

test('푸시 접수 불명과 처리 중인 시도는 실패로 분리 집계하며 재시도하지 않는다', async () => {
  for (const mode of ['timeout', 'commit']) {
    const { db, flags } = mockDb();
    flags.updateMissing = mode === 'commit';
    let attempts = 0;
    const send = morningSender(db, store, day, async () => {
      attempts++;
      if (mode === 'timeout') throw { statusCode: 408 };
    });
    assert.deepEqual(await pushToOwner(db, store.owner_id, payload, send), {
      sent: 0, failed: 2, gone: 0, ambiguous: 2,
    });
    assert.deepEqual(await pushToOwner(db, store.owner_id, payload, send), {
      sent: 0, failed: 2, gone: 0, [mode === 'timeout' ? 'ambiguous' : 'pending']: 2,
    });
    assert.equal(attempts, 2);
  }
});

test('발송 후 기록의 소유 매장이 바뀌면 해당 기록을 수정·삭제하지 않는다', async () => {
  for (const reject of [true, false]) {
    const { db, records } = mockDb();
    const send = morningSender(db, store, day, async () => {
      const receipt = [...records.values()][0];
      receipt.store_id = 'different';
      if (reject) throw { statusCode: 503 };
    });
    await assert.rejects(send(devices[0], ''), /접수 여부 확인/);
    assert.equal(records.size, 1);
    assert.equal([...records.values()][0].detail.state, 'sending');
  }
});

function targetDb(rows: unknown[], count = rows.length) {
  const conditions: unknown[][] = [];
  const db = { from(table: string) {
    const query = {
      select(fields: string, opts: object) {
        assert.deepEqual(opts, { count: 'exact' });
        if (table === 'posts') assert.match(fields, /body_plain,metadata,stores!inner/);
        return query;
      },
      eq(...args: unknown[]) { conditions.push(['eq', ...args]); return query; },
      not(...args: unknown[]) { conditions.push(['not', ...args]); return query; },
      in(...args: unknown[]) { conditions.push(['in', ...args]); return query; },
      gte(...args: unknown[]) { conditions.push(['gte', ...args]); return query; },
      lt(...args: unknown[]) { conditions.push(['lt', ...args]); return query; },
      contains(...args: unknown[]) { conditions.push(['contains', ...args]); return query; },
      then(done: (v: unknown) => void) { done({ data: rows, count, error: null }); },
    };
    return query;
  } } as unknown as SupabaseClient;
  return { db, conditions };
}

test('조회 결과 잘림·실행 옵션 오류가 전체 실발송으로 확대되지 않는다', async () => {
  const id = '01000000-0000-4000-8000-000000000001';
  const item = { ...store, id };
  const { db, conditions } = targetDb([item]);
  assert.deepEqual(await morningTargets(db, ['--dry', '--store=' + id]), { stores: [item], dry: true });
  assert.deepEqual(conditions, [['not', 'onboarded_at', 'is', null], ['eq', 'id', id]]);
  for (const args of [['--dryy'], ['--force'], ['--store='], ['--store=' + id.replace(/1$/, '2')]]) {
    await assert.rejects(morningTargets(db, args));
  }
  await assert.rejects(morningTargets(targetDb([item], 2).db, []), /전체 조회 실패/);
});

test('오늘 매장·소유자·시간 범위에 해당하는 자동 초안만 확인하고 불명확한 결과는 거절한다', async () => {
  const window = morningWindow(Date.parse('2026-12-22T00:00:00Z'));
  const row = { store_id: 'shop', stores: { owner_id: 'owner' }, channel: 'instagram',
    status: 'draft', body_plain: '테스트', metadata: { auto: 'daily' } };
  const { db, conditions } = targetDb([row]);
  assert.equal((await morningDrafts(db, store, window)).ready, 1);
  assert.deepEqual(conditions, [
    ['eq', 'store_id', 'shop'], ['eq', 'stores.owner_id', 'owner'], ['not', 'stores.onboarded_at', 'is', null],
    ['gte', 'created_at', window.from], ['lt', 'created_at', window.until],
    ['in', 'status', ['draft', 'ready', 'sent_to_owner', 'published']], ['contains', 'metadata', { auto: 'daily' }],
  ]);
  for (const fixture of [targetDb([row], 2), targetDb([{ ...row, store_id: 'other' }]),
    targetDb([{ ...row, stores: { owner_id: 'other' } }])]) {
    await assert.rejects(morningDrafts(fixture.db, store, window), /전체 조회 실패/);
  }
});
