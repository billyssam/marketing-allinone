import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ChannelDraftBundle } from '../../shared/content-engine/orchestrator';
import type { ChannelId } from '../../shared/channels/registry';
import { contentChannelsFor } from '../../shared/channels/registry';
import { generationInput } from '../../shared/generation-input';
import { composerChannels, generationOutcome, validDraftChannels } from '../../shared/draft-receipt';
import { persistDrafts, recentPostTitles } from '../../web/src/lib/posts';
import { submitManualDraft } from '../../web/src/lib/manual-generation';

const requested: ChannelId[] = ['naver_blog', 'instagram', 'google_business'];
const store = 'store';
const text = '오늘 준비한 메뉴를 안내합니다. '.repeat(30);
function bundle(): ChannelDraftBundle {
  return {
    master: { title: '오늘의 안내', bodyHtml: '<p>오늘의 안내</p>', tags: [], suggestedPhotoOrder: [] },
    perChannel: Object.fromEntries(requested.map(id => [id, { bodyPlain: text }])),
    channels: [...requested], degraded: false, salvaged: null,
  };
}

type Row = { id: string; store_id: string; channel: string; status: string; metadata: {
  engineChannel: string; reviewRequired: boolean; quality: { severity: string; rule: string }[];
} };

function fakePosts(change: (rows: Row[]) => Row[] = rows => rows) {
  const writes: Row[][] = [];
  const db = { from(table: string) {
    assert.equal(table, 'posts');
    return { insert(rows: Row[]) {
      writes.push(rows);
      return { select: async () => ({
        data: change(rows.map((row, i) => ({ ...row, id: `20000000-0000-4000-8000-${String(i).padStart(12, '0')}` }))),
        error: null,
      }) };
    } };
  } } as unknown as SupabaseClient;
  return { db, writes };
}

test('직접 생성은 블로그 한 곳이 기본이며 전체 선택 시 설정한 초안 채널만 보낸다', () => {
  const configured = contentChannelsFor(['instagram', 'google_business', 'instagram', 'smartstore']);
  assert.deepEqual(composerChannels('blog', configured), ['naver_blog']);
  assert.deepEqual(composerChannels('blog_insta', configured), ['naver_blog', 'instagram']);
  assert.deepEqual(composerChannels('configured', configured), requested);
  assert.deepEqual(composerChannels('configured', []), []);
  assert.equal(generationInput.safeParse({ channels: [] }).success, false);
  assert.equal(generationInput.safeParse({}).success, true);
  for (const ids of [[], null, ['naver_blog', 'naver_blog'], ['smartstore'], ['constructor'], ['blog'], ['google_gbp']]) {
    assert.equal(validDraftChannels(ids), false);
  }
});

test('개수만 같은 잘못된 채널·누락·중복·미지원·빈 본문은 일괄 저장 전에 중단한다', async () => {
  const { db, writes } = fakePosts();
  for (const alter of [
    (b: ChannelDraftBundle) => { b.channels = []; b.perChannel = {}; },
    (b: ChannelDraftBundle) => { b.channels.push('instagram'); },
    (b: ChannelDraftBundle) => { b.channels = ['smartstore']; b.perChannel = { smartstore: { bodyPlain: text } }; },
    (b: ChannelDraftBundle) => { delete b.perChannel.instagram; },
    (b: ChannelDraftBundle) => { b.perChannel.facebook = { bodyPlain: text }; },
    (b: ChannelDraftBundle) => { delete b.perChannel.instagram; b.perChannel.facebook = { bodyPlain: text }; },
    (b: ChannelDraftBundle) => { b.perChannel.instagram.bodyPlain = '  \n\u200B  '; },
  ]) {
    const value = bundle();
    alter(value);
    await assert.rejects(persistDrafts(db, store, value));
  }
  await assert.rejects(persistDrafts(db, store, bundle(), '', ['naver_blog', 'instagram', 'facebook']));
  assert.equal(writes.length, 0);
});

test('블로그·인스타·구글 비즈니스의 실제 posts 채널명과 저장 결과를 순서 무관하게 대조한다', async () => {
  const { db, writes } = fakePosts(rows => rows.reverse());
  const posts = await persistDrafts(db, store, bundle(), '가상점', requested);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].map(row => row.channel), ['blog', 'instagram', 'google_gbp']);
  assert.deepEqual(posts.map(p => p.engineChannel), ['google_business', 'instagram', 'naver_blog']);
  const receipt = { storeId: store, posts, count: 3, reviewRequired: posts.some(p => p.reviewRequired) };
  assert.equal(generationOutcome(store, requested, receipt), receipt.reviewRequired ? 'review' : 'saved');
  for (const mismatch of [{}, null, { ...receipt, count: 0 }, { ...receipt, storeId: 'other' },
    { ...receipt, posts: [] }, { ...receipt, posts: [...posts, posts[0]] }, { ...receipt, posts: posts.slice(1) },
    { ...receipt, reviewRequired: !receipt.reviewRequired }]) {
    assert.equal(generationOutcome(store, requested, mismatch), 'unconfirmed');
  }
});

test('저장 응답의 잘못된 식별자, 채널, 매장, 상태 또는 누락·추가를 거부하며 재시도하지 않는다', async () => {
  const changes: ((rows: Row[]) => Row[])[] = [
    rows => rows.slice(1), rows => [...rows, rows[0]],
    rows => { rows[1].id = rows[0].id; return rows; },
    rows => { rows[0].id = 'invalid'; return rows; },
    rows => { rows[0].channel = 'google_business'; return rows; },
    rows => { rows[0].metadata.engineChannel = 'facebook'; return rows; },
    rows => { rows[0].store_id = 'other'; return rows; },
    rows => { rows[0].status = 'failed'; return rows; },
    rows => { rows[0].metadata.reviewRequired = !rows[0].metadata.reviewRequired; return rows; },
  ];
  for (const change of changes) {
    const { db, writes } = fakePosts(change);
    await assert.rejects(persistDrafts(db, store, bundle()), /목록/);
    assert.equal(writes.length, 1);
  }
});

test('근거 없는 가격은 검토 신호를 수동 초안 전체에 남긴다', async () => {
  const { db, writes } = fakePosts();
  const value = bundle();
  value.factIssues = [{ channel: 'blog', severity: 'critical', rule: 'unverified-price', detail: '등록 정보에 없는 가격' }];
  const posts = await persistDrafts(db, store, value);
  assert.ok(posts.every(p => p.reviewRequired));
  assert.ok(writes[0].every(row => row.metadata.quality.some(issue => issue.rule === 'unverified-price')));
  assert.equal(generationOutcome(store, requested, { storeId: store, posts, count: 3, reviewRequired: true }), 'review');
});

test('직접 생성 전 최근 제목 조회 오류는 빈 이력으로 대체하지 않는다', async () => {
  function fakeHistory(data: unknown, error: unknown = null) {
    const query = {
      select() { return this; }, eq() { return this; }, not() { return this; }, order() { return this; },
      async limit(n: number) { assert.equal(n, 12); return { data, error }; },
    };
    return { from: () => query } as unknown as SupabaseClient;
  }
  await assert.rejects(recentPostTitles(fakeHistory([], { message: 'private' }), store), /생성하지 않았어요/);
  await assert.rejects(recentPostTitles(fakeHistory(null), store));
  await assert.rejects(recentPostTitles(fakeHistory([{ title: 123 }]), store));
  assert.deepEqual(await recentPostTitles(fakeHistory([]), store), []);
  assert.deepEqual(await recentPostTitles(fakeHistory([{ title: '가상 제목' }]), store), ['가상 제목']);
});

test('같은 매장의 첫 글 재시도와 수동 생성이 동시에 눌려도 한 요청만 제출한다', async () => {
  const input = { storeId: store, channels: requested, targetLength: 'medium' as const };
  const posts = await persistDrafts(fakePosts().db, store, bundle());
  let calls = 0;
  const send = async () => {
    calls++;
    return Response.json({ storeId: store, count: 3, posts, reviewRequired: posts.some(post => post.reviewRequired) });
  };
  const [first, duplicate] = await Promise.all([submitManualDraft(input, send), submitManualDraft(input, send)]);
  assert.equal(calls, 1);
  assert.ok(first.saved);
  assert.match(duplicate.error ?? '', /이미/);
  assert.ok((await submitManualDraft(input, send)).saved);
  assert.equal(calls, 2);
});

test('빈 생성 결과·오류·타임아웃은 저장 성공으로 보이지 않으며 자동 재시도하지 않는다', async () => {
  const input = { storeId: store, channels: requested, targetLength: 'medium' as const };
  for (const send of [async () => Response.json({ count: 0, posts: [] }), async () => new Response('bad', { status: 502 }),
    async () => { throw new Error('private-only'); }]) {
    let attempts = 0;
    const result = await submitManualDraft(input, () => { attempts++; return send(); });
    assert.match(result.error ?? '', /목록/);
    assert.doesNotMatch(result.error ?? '', /private-only/);
    assert.equal(result.saved, undefined);
    assert.equal(attempts, 1);
  }
});
