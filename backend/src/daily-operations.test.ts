import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  archiveStaleDrafts, dailyFailure, dailyOptions, dailyPlan, dailyStores, dailyWindow,
  readDailyPlan, saveDailyDrafts, withDailyRetry,
} from './daily-operations.js';

const a = '01000000-0000-4000-8000-000000000001';
const b = '01000000-0000-4000-8000-000000000002';
const c = '01000000-0000-4000-8000-000000000003';
const today = '2026-12-22T00:05:00.000Z';
const yesterday = '2026-12-21T04:00:00.000Z';
const window = dailyWindow(Date.parse(today));
const row = (channel: string, id = channel, store = a, status = 'draft', created = today) => ({
  id, store_id: store, channel, status, updated_at: created, created_at: created,
  title: '예시', body_plain: '가상 매장의 안내', metadata: { auto: 'daily', reviewRequired: false },
});
const draft = (channel = 'blog') => ({ ...row(channel), status: 'draft' as const });

// In-memory PostgREST double. Neither the production CLI nor an SDK client is started.
function fixture(initial: ReturnType<typeof row>[]) {
  const state = { failure: '', inserts: 0, archives: 0 };
  const tables: Record<string, Array<Record<string, any>>> = {
    stores: [{ id: a, onboarded_at: yesterday }, { id: b, onboarded_at: today }, { id: c, onboarded_at: null }],
    channel_connections: [{ store_id: b, channel_id: 'instagram' }],
    posts: initial,
  };
  const db = { from(table: string) {
    type Item = Record<string, any>;
    const filters: ((item: Item) => boolean)[] = [];
    let changes: Item | undefined;
    let input: Item[] | undefined;
    const execute = () => {
      const error = { message: '가상 민감 본문' };
      if (state.failure === table) return { error, data: null, count: null };
      let data = tables[table].filter((item) => filters.every((ok) => ok(item)));
      if (input) {
        state.inserts++;
        if (state.failure === 'insert' || input.some((item) => data.some(({ id }) => id === item.id))) {
          return { error, data: null, count: null };
        }
        tables[table].push(...input);
        data = state.failure === 'lost' ? [] : input;
      }
      if (changes) {
        state.archives++;
        if (state.failure === 'archive') return { error, data: null, count: null };
        for (const item of data) Object.assign(item, changes);
      }
      return { error: null, data, count: data.length + (state.failure === 'truncated' ? 1 : 0) };
    };
    const query = {
      select() { return this; },
      update(value: Item) { changes = value; return this; },
      insert(value: Item[]) { input = value; return this; },
      eq(key: string, value: unknown) { filters.push((r) => r[key] === value); return this; },
      is(key: string, value: unknown) { return this.eq(key, value); },
      not(key: string, op: string, value: unknown) { assert.equal(op, 'is'); filters.push((r) => r[key] !== value); return this; },
      lt(key: string, value: string) { filters.push((r) => r[key] < value); return this; },
      gte(key: string, value: string) { filters.push((r) => r[key] >= value); return this; },
      contains(key: string, value: Item) { filters.push((r) => Object.keys(value).every((k) => r[key][k] === value[k])); return this; },
      async maybeSingle() { const result = execute(); return { ...result, data: result.data?.[0] ?? null }; },
      then(resolve: (value: ReturnType<typeof execute>) => void) { resolve(execute()); },
    };
    return query;
  } } as unknown as SupabaseClient;
  return { state, db, posts: tables.posts };
}

test('KST midnight, --store isolation and incomplete onboarding', async () => {
  assert.equal(window.start, '2026-12-21T15:00:00.000Z');
  assert.equal(window.end, '2026-12-22T15:00:00.000Z');
  const options = dailyOptions(['--store=' + a, '--force']);
  assert.deepEqual(options, { storeId: a, force: true });
  for (const args of [['--store='], ['--store', a], ['--store=' + a, '--store=' + b], ['--stores=' + a]]) {
    assert.throws(() => dailyOptions(args), /실행 옵션 오류/);
  }
  const { db } = fixture([]);
  assert.deepEqual((await dailyStores(db, {})).map((s) => s.id), [a, b]);
  assert.deepEqual((await dailyStores(db, options)).map((s) => s.id), [a]);
  assert.deepEqual((await dailyStores(db, { before: window.start })).map((s) => s.id), [a]);
  await assert.rejects(dailyStores(db, { storeId: c }), /미완료/);
});

test('stale archival affects only the target store and drafts in scope', async () => {
  const old = '2026-11-20T00:00:00.000Z';
  const manual = (id: string, created: string) => ({
    ...row('blog', id, a, 'draft', created), metadata: { auto: 'manual', reviewRequired: false },
  });
  const { db, posts } = fixture([
    row('blog', 'target', a, 'draft', yesterday), row('blog', 'other', b, 'draft', old),
    row('blog', 'incomplete', c, 'draft', old), row('blog', 'sent', a, 'published', old),
    manual('current-manual', yesterday), manual('stale-manual', old), row('blog', 'today'),
  ]);
  await archiveStaleDrafts(db, a, window);
  assert.deepEqual(posts.filter((r) => r.status === 'archived').map((r) => r.id), ['target', 'stale-manual']);
});

test('missing daily channels are retried alone. Posted and held drafts are not silently regenerated', async () => {
  const { db } = fixture([
    row('blog', 'b1', b, 'published'), row('instagram', 'i0', b, 'archived'),
    row('instagram', 'i1', b, 'failed'), row('instagram', 'i2', a), row('instagram', 'i3', b, 'draft', window.end),
  ]);
  const plan = await readDailyPlan(db, b, window, true);
  assert.deepEqual(plan.missing, ['instagram']);
  assert.deepEqual(plan.generate, ['instagram']);
  assert.deepEqual(plan.replace, []);
  const ready = dailyPlan(['google_business'], [row('blog'), row('google_gbp')]);
  assert.deepEqual(ready.missing, []);
  const held = draft();
  held.metadata.reviewRequired = true;
  assert.equal(dailyPlan([], [held]).held.length, 1);
  assert.deepEqual(dailyPlan([], [held]).generate, []);
  assert.deepEqual(dailyPlan([], [held, row('blog', 'another')]).duplicates, ['naver_blog']);
});

test('read and truncation failures do not turn into empty stores or a new generation', async () => {
  const { db, state } = fixture([]);
  for (const failure of ['posts', 'channel_connections', 'truncated']) {
    state.failure = failure;
    await assert.rejects(readDailyPlan(db, a, window), /조회 실패/);
  }
  await assert.rejects(dailyStores(db, {}), /전체 조회 실패/);
  assert.equal(state.inserts + state.archives, 0);
});

test('review holds survive even a forced refresh, including legacy failed posts', () => {
  for (const status of ['draft', 'failed']) {
    const held = { ...row('blog'), status, metadata: { reviewRequired: true } };
    const plan = dailyPlan([], [held], true);
    assert.deepEqual(plan.generate, []);
    assert.deepEqual(plan.replace, []);
    assert.equal(plan.held.length, 1);
  }
});

test('force leaves original intact on incomplete generation, review hold, insert failure or uncertain response', async () => {
  for (const failure of ['empty', 'held', 'insert', 'lost']) {
    const old = row('blog', 'original');
    const { db, state } = fixture([old]);
    const plan = await readDailyPlan(db, a, window, true);
    state.failure = failure;
    const next = draft();
    next.metadata.reviewRequired = failure === 'held';
    await assert.rejects(saveDailyDrafts(db, a, window, plan, failure === 'empty' ? [] : [next]));
    assert.equal(state.inserts, ['lost', 'insert'].includes(failure) ? 1 : 0);
    assert.equal(old.status, 'draft');
    assert.equal(state.archives, 0);
  }
});

test('force replaces only the previous draft and protects edits made in flight', async () => {
  for (const edit of [true, false]) {
    const old = row('blog', 'original');
    const { db, posts } = fixture([old]);
    const plan = await readDailyPlan(db, a, window, true);
    if (edit) posts[0] = { ...old, updated_at: '2026-12-22T01:00:00.000Z' };
    const save = saveDailyDrafts(db, a, window, plan, [draft()]);
    if (edit) await assert.rejects(save, /이전 글 보관 미확인/);
    else await save;
    assert.equal(posts[0].status, edit ? 'draft' : 'archived');
    assert.equal(posts[1].status, 'draft');
    assert.notEqual(posts[1].id, old.id);
    assert.equal((await readDailyPlan(db, a, window)).duplicates.length, edit ? 1 : 0);
  }
});

test('same-store concurrent inserts have the same daily primary key, only one set persists', async () => {
  const { db, posts } = fixture([]);
  const plan = await readDailyPlan(db, a, window);
  const outcomes = await Promise.allSettled([1, 2].map(() => saveDailyDrafts(db, a, window, plan, [draft()])));
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(posts.length, 1);
  assert.deepEqual((await readDailyPlan(db, a, window)).generate, []);
});

test('two-channel sets are indivisible, and a cleanup failure is reported rather than triggering regeneration', async () => {
  const { db, state, posts } = fixture([]);
  const plan = await readDailyPlan(db, b, window);
  const blog = { ...draft('blog'), store_id: b };
  const instagram = { ...draft('instagram'), store_id: b };
  await assert.rejects(saveDailyDrafts(db, b, window, plan, [blog]), /채널/);
  await assert.rejects(saveDailyDrafts(db, b, window, plan, [blog, draft('instagram')]), /매장/);
  assert.equal(state.inserts, 0);
  state.failure = 'archive';
  await assert.rejects(saveDailyDrafts(db, b, window, plan, [blog, instagram]), /보관 실패/);
  assert.equal(posts.length, 2);
  assert.deepEqual((await readDailyPlan(db, b, window)).generate, []);
});

test('public retry logs and error summaries contain no raw provider input or address', async (t) => {
  const logs: string[] = [];
  const capture = (line: string) => { logs.push(line); };
  t.mock.method(console, 'log', capture);
  t.mock.method(console, 'warn', capture);
  const warn = console.warn;
  const waits: number[] = [];
  let attempts = 0;
  const leak = '가상상호 가상주소 가상본문';
  await assert.rejects(withDailyRetry('매장 x123', async () => {
    attempts++;
    console.warn(leak);
    throw new Error('429 ' + leak);
  }, async (ms) => { waits.push(ms); }, true));
  assert.equal(console.warn, warn);
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [65000, 65000]);
  assert.doesNotMatch(logs.join(' '), /가상/);
  assert.match(logs.join(' '), /매장 x123/);
  assert.doesNotMatch(dailyFailure(new Error('503 ' + leak)), /가상/);
  await assert.rejects(withDailyRetry('매장 x123', async () => { throw new Error('generateContent 503'); },
    async () => { throw new Error('unexpected retry'); }, true), /503/);
});
