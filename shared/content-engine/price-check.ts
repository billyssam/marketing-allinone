import { CHANNEL_TO_POST, type ChannelId } from '../channels/registry';
import type { DraftContent } from '../channels/adapter';
import type { QualityIssue } from './quality';
import type { StoreOffering } from './types';

export const PRICE_NOTE = '매장에 등록된 가격과 대조할 수 없는 금액이 있어요. 게시 전에 상품명과 금액을 확인해주세요.';

// Only structured offering data is evidence. The AI-written master, a calendar
// date or an address containing the same digits cannot validate a price.
export function priceIssues(
  drafts: Record<string, DraftContent>, offerings: StoreOffering[],
): QualityIssue[] {
  const known = new Set(offerings.map(o => o.price).filter((p): p is number =>
    typeof p === 'number' && Number.isSafeInteger(p) && p >= 0));
  const issues: QualityIssue[] = [];
  for (const [id, draft] of Object.entries(drafts)) {
    const text = [draft.title, draft.bodyPlain, ...(draft.tags ?? [])].join('\n').normalize('NFKC');
    // Capture complete tokens first. Never validate "15,000원" by its "5,000원" suffix.
    const matches = text.matchAll(/(?:[₩￦]\s*(\d[\d,]*(?:\.\d+)?)|(?<![\d.,])(\d[\d,]*(?:\.\d+)?)\s*(만|천)?\s*원(?!칙|장|소|본|료|래|예|단|문|서|동|주민))/gu);
    for (const match of matches) {
      const part = match[1] ?? match[2];
      const valid = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(part);
      const multiplier = match[3] === '만' ? 10000 : match[3] === '천' ? 1000 : 1;
      const won = Number(part.replace(/,/g, '')) * multiplier;
      if (!valid || !known.has(won)) {
        issues.push({ channel: CHANNEL_TO_POST[id as ChannelId] ?? id, rule: 'unverified-price', severity: 'critical', detail: PRICE_NOTE });
        break;
      }
    }
  }
  return issues;
}
