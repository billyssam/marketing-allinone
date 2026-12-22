import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { prepareMode, undoPublication, writePostVersion } from '../../shared/publication-proof';
import { getPreparePost } from '../../web/src/lib/posts';

const version = '2026-12-22T00:00:00.000123+00:00';
const row = { id: 'post', status: 'draft', updated_at: version, channel: 'blog', body_plain: '테스트 본문' };

function memoryDb(initial: Record<string, unknown> | null, unavailable = false) {
  let stored = initial;
  let attempts = 0;
  const db = {
    from(table: string) {
      assert.equal(table, 'posts');
      let patch: Record<string, unknown> | null = null;
      const filters: Record<string, unknown> = {};
      return {
        select(fields: string) { assert.match(fields, /updated_at/); return this; },
        update(values: Record<string, unknown>) { attempts++; patch = values; return this; },
        eq(key: string, value: unknown) { filters[key] = value; return this; },
        async maybeSingle() {
          if (unavailable) return { data: null, error: { message: 'internal-only' } };
          if (!stored || !Object.entries(filters).every(([key, value]) => stored?.[key] === value)) {
            return { data: null, error: null };
          }
          if (patch) {
            assert.deepEqual(Object.keys(filters).sort(), ['id', 'status', 'updated_at']);
            stored = { ...stored, ...patch, updated_at: String(patch.updated_at).replace('Z', '+00:00') };
          }
          return { data: stored, error: null };
        },
      };
    },
  } as unknown as SupabaseClient;
  return { db, attempts: () => attempts, stored: () => stored };
}

test('보관·발행·실패한 글의 옛 링크에서 복사용 초안이 반환되지 않는다', async () => {
  for (const status of ['archived', 'published', 'failed', 'unknown']) {
    assert.equal(prepareMode(status, false), 'blocked');
    assert.equal(await getPreparePost(memoryDb({ ...row, status }).db, row.id), 'unavailable');
  }
  assert.equal(await getPreparePost(memoryDb({ ...row, updated_at: null }).db, row.id), 'unavailable');
});

test('실패한 검토 대상은 수정 화면으로만 보낸다. 보관·발행 상태에는 검토 예외가 없다', async () => {
  for (const status of ['draft', 'ready', 'failed']) {
    const data = await getPreparePost(memoryDb({ ...row, status, metadata: { reviewRequired: true } }).db, row.id);
    assert.ok(data && data !== 'unavailable');
    assert.equal(data.updatedAt, version);
    assert.equal(prepareMode(data.status, data.reviewRequired), 'review');
  }
  for (const status of ['published', 'archived', 'sent_to_owner']) assert.equal(prepareMode(status, true), 'blocked');
  for (const status of ['draft', 'ready', 'sent_to_owner']) assert.equal(prepareMode(status, false), 'copy');
});

test('조회 실패와 접근할 수 없는 글을 구분하고 원문 오류는 노출하지 않는다', async () => {
  assert.equal(await getPreparePost(memoryDb(null).db, row.id), null);
  await assert.rejects(getPreparePost(memoryDb(null, true).db, row.id), { message: '초안 조회 실패' });
});

test('버전 누락과 마이크로초 차이를 모두 거부하고 갱신을 요청하지 않는다', async () => {
  const query = memoryDb(row);
  for (const expected of [null, undefined, '', 'invalid', version.replace('123', '124')]) {
    const result = await writePostVersion(query.db, row.id, row, expected, { title: '수정' });
    assert.ok(!result.ok && result.conflict);
  }
  assert.equal(query.attempts(), 0);
});

test('수정·게시 확인·취소 모두 읽기 직후 다른 탭의 저장 또는 상태 변경이 있으면 충돌로 처리한다', async () => {
  for (const changes of [{ title: '수정' }, { status: 'published' }, undoPublication(null)]) {
    const current = { ...row, status: 'external_url' in changes ? 'published' : 'draft' };
    for (const actual of [{ ...current, status: 'archived' }, { ...current, updated_at: version.replace('123', '124') }]) {
      const query = memoryDb(actual);
      const result = await writePostVersion(query.db, row.id, current, version, changes);
      assert.ok(!result.ok && result.conflict);
      assert.deepEqual(query.stored(), actual);
    }
  }
});

test('저장 직후 DB가 돌려준 버전으로만 연속 수정과 게시 확인을 진행한다', async () => {
  const query = memoryDb(row);
  const first = await writePostVersion(query.db, row.id, row, version, { title: '제목' });
  assert.ok(first.ok);
  assert.equal(first.updatedAt, query.stored()?.updated_at);
  const next = { ...row, updated_at: first.updatedAt };
  const result = await writePostVersion(query.db, row.id, next, first.updatedAt, { status: 'published' });
  assert.ok(result.ok);
  assert.notEqual(result.updatedAt, first.updatedAt);
  assert.equal(query.stored()?.status, 'published');
  const duplicate = await writePostVersion(query.db, row.id, next, first.updatedAt, { status: 'published' });
  assert.ok(!duplicate.ok && duplicate.conflict);
});

test('게시 취소 시 이전 발행 주소·시각·확인 증거만 지우고 기존 품질·검토 정보를 보존한다', () => {
  const metadata = { publicationProof: { mode: 'owner_confirmed' }, quality: ['보존'], reviewedAt: version };
  assert.deepEqual(undoPublication(metadata), {
    status: 'draft', published_at: null, external_url: null, metadata: { quality: ['보존'], reviewedAt: version },
  });
  assert.ok(metadata.publicationProof);
});

test('DB 장애를 충돌이나 저장 성공으로 처리하지 않는다', async () => {
  const result = await writePostVersion(memoryDb(row, true).db, row.id, row, version, { title: '수정' });
  assert.ok(!result.ok && !result.conflict);
  assert.doesNotMatch(result.error, /internal-only/);
});
