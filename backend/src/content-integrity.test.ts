import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampCaption, fabricatedNumbers } from '../../shared/content-engine/caption.js';
import { instagramCaption } from '../../shared/content-engine/channel-formatter.js';
import { priceIssues } from '../../shared/content-engine/price-check.js';
import { resolveOfferings } from '../../shared/content-engine/offerings.js';

test('final price claims need structured evidence even when the same digits occur elsewhere', () => {
  const menu = [{ name: '가상 메뉴', price: 12000 }];
  for (const bodyPlain of ['지금 12,000원입니다', '1.2만원', '₩12000', '１２，０００원']) {
    assert.deepEqual(priceIssues({ naver_blog: { bodyPlain } }, menu), []);
    const [issue] = priceIssues({ naver_blog: { bodyPlain } }, []);
    assert.equal(issue.severity, 'critical');
    assert.equal(issue.channel, 'blog');
  }
  const [issue] = priceIssues({ google_business: { title: '특가 112,000원', bodyPlain: '안내' } }, menu);
  assert.equal(issue.channel, 'google_gbp');
  assert.equal(issue.rule, 'unverified-price');
  assert.equal(priceIssues({ threads: { bodyPlain: '100일 2026년 12월 22일 방문' } }, []).length, 0);
});

test('owner-provided prices override conflicting imported data', () => {
  const offerings = resolveOfferings({ offerings: [{ name: '가상 메뉴', price: 5500 }] },
    { name: '예시', address: '', categories: [], menu: [{ name: '가상 메뉴', price: 5000 }] });
  assert.equal(priceIssues({ threads: { bodyPlain: '오늘 5천원' } }, offerings).length, 1);
  assert.deepEqual(priceIssues({ threads: { bodyPlain: '오늘 5,500원' } }, offerings), []);
  assert.deepEqual(fabricatedNumbers('5,500원, 매일 11시', '5500원과 11시'), []);
});

test('unbroken text, emoji and appended tags all stay inside the channel budget', () => {
  for (const limit of [0, 1, 8, 500]) {
    const text = clampCaption('🛎'.repeat(504), limit);
    assert.ok(text.length <= limit);
    assert.doesNotMatch(text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  }
  const caption = instagramCaption('글'.repeat(2200), ['#예시', '예시', '다른 태그', '잘못!', '가'.repeat(500)]);
  assert.ok(caption.bodyPlain.length <= 2200);
  assert.ok(caption.bodyPlain.endsWith('#예시 #다른태그'));
  assert.deepEqual(caption.tags, ['예시', '다른태그']);
  assert.deepEqual(instagramCaption('글 #News', ['news', '소식']).tags, ['소식']);
});
