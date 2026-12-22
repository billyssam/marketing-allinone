import type { ChannelId } from '@shared/channels/registry';
import { generationOutcome, validDraftChannels } from '@shared/draft-receipt';

const activeStores = new Set<string>();
const UNCONFIRMED = '초안 저장 결과를 확인할 수 없어요. 중복 생성을 피하려면 글 목록을 먼저 확인해주세요.';

/** 대시보드의 첫 글 재시도와 수동 생성 양쪽에서 중복 요청과 부분 성공을 막는다.
 * 탭 사이의 동시 실행과 일일 한도는 기존 서버 예약이 별도로 막는다. */
export async function submitManualDraft(input: {
  storeId: string;
  channels: ChannelId[];
  targetLength: 'short' | 'medium' | 'long';
  angle?: string;
}, send: typeof fetch = fetch): Promise<{ error: string; saved?: never } | { saved: string; error?: never }> {
  const { storeId, channels } = input;
  if (!storeId || !validDraftChannels(channels)) return { error: '매장과 생성할 채널을 확인해주세요.' };
  if (activeStores.has(storeId)) return { error: '이 매장의 초안을 이미 만들고 있어요. 잠시 기다려주세요.' };
  activeStores.add(storeId);
  try {
    const res = await send('/api/generate', {
      method: 'POST', signal: AbortSignal.timeout(70000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status >= 500 && res.status !== 503) return { error: UNCONFIRMED };
      if (typeof data?.error === 'string' && data.error.trim()) return { error: data.error };
      if (res.status === 429) return { error: '지금 초안 생성 요청이 많아요. 잠시 후 다시 시도해주세요.' };
      if (res.status === 503) return { error: '초안 생성 연결을 확인하고 있어요. 잠시 후 다시 시도해주세요.' };
      return { error: '생성 요청을 처리하지 못했어요.' };
    }
    const outcome = generationOutcome(storeId, channels, data);
    if (outcome === 'unconfirmed') return { error: UNCONFIRMED };
    return { saved: outcome === 'review' ? '저장한 초안을 검토하고 수정해주세요.' : `초안 ${channels.length}건을 저장했어요.` };
  } catch {
    return { error: UNCONFIRMED };
  } finally {
    activeStores.delete(storeId);
  }
}
