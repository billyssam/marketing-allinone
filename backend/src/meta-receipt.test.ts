import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { issueMetaReceipt, verifyMetaReceipt } from '../../shared/channels/meta-receipt';

const now = 1_798_000_000_123;
const keys = { meta: 'mock-instagram', facebook: 'mock-facebook', threads: 'mock-threads' };
const kinds = ['meta', 'facebook', 'threads'] as const;

test('연결 정리 확인 코드는 채널과 밀리초 시각을 보존하고 같은 시각에도 매번 달라진다', () => {
  for (const kind of kinds) {
    const code = issueMetaReceipt(kind, keys[kind], now);
    assert.notEqual(code, issueMetaReceipt(kind, keys[kind], now));
    assert.ok(code.length <= 106);
    assert.equal(encodeURIComponent(code), code);
    assert.deepEqual(verifyMetaReceipt(code, keys, now), { kind, completedAt: now });
    assert.deepEqual(verifyMetaReceipt(code, keys, now + 86_400_000), { kind, completedAt: now });
    assert.equal(verifyMetaReceipt(code, keys, now - 1), null);
    assert.equal(verifyMetaReceipt(code, {}, now), null);
    assert.equal(verifyMetaReceipt(code, { ...keys, [kind]: 'changed' }, now), null);
  }
});

test('서명은 요청 용도와 채널, 시각, 난수 전체에 묶인다', () => {
  const code = issueMetaReceipt('meta', keys.meta, now);
  const sameKey = { meta: keys.meta, facebook: keys.meta };
  const parts = code.split('.');
  for (const [index, value] of ['md2', 'facebook', String(now - 1), 'a'.repeat(32), 'b'.repeat(43)].entries()) {
    const changed = parts.slice();
    changed[index] = value === parts[index] ? 'c'.repeat(value.length) : value;
    assert.equal(verifyMetaReceipt(changed.join('.'), sameKey, now), null);
  }
  const body = parts.slice(0, -1).join('.');
  const unrelated = createHmac('sha256', keys.meta).update(body).digest('base64url');
  assert.equal(verifyMetaReceipt(body + '.' + unrelated, keys, now), null);
});

test('이전 확인 코드, 임의 문자열, 중복 쿼리, 잘린 값과 비정규 인코딩은 확인되지 않는다', () => {
  const code = issueMetaReceipt('threads', keys.threads, now);
  const legacy = 'ig-00000000-0000-4000-a000-000000000000';
  for (const malformed of [
    '', legacy, 'done', 'x'.repeat(10000), ' ' + code, code + '\n', code + '=', code + '.',
    code.slice(0, -1), code.replace('threads', 'unknown'), code.replace(String(now), '0' + now),
    [code, code] as unknown as string, undefined as unknown as string,
  ]) assert.equal(verifyMetaReceipt(malformed, keys, now), null);
});

test('설정 누락과 잘못된 처리 시각은 확인 코드를 만들거나 확인할 수 없다', () => {
  const code = issueMetaReceipt('facebook', keys.facebook, now);
  for (const secret of ['', '   ']) {
    assert.throws(() => issueMetaReceipt('facebook', secret, now));
    assert.equal(verifyMetaReceipt(code, { facebook: secret }, now), null);
  }
  for (const time of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => issueMetaReceipt('facebook', keys.facebook, time));
    assert.equal(verifyMetaReceipt(code, keys, time), null);
  }
  assert.throws(() => issueMetaReceipt('other' as 'meta', keys.meta, now));
  const latest = 8_640_000_000_000_000;
  assert.equal(verifyMetaReceipt(issueMetaReceipt('facebook', keys.facebook, latest), keys, latest)?.completedAt, latest);
});
