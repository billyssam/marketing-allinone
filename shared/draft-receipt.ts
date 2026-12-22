import { CHANNEL_TO_POST, CONTENT_CHANNELS, type ChannelId } from './channels/registry';

export function validDraftChannels(ids: unknown): ids is ChannelId[] {
  if (!Array.isArray(ids) || !ids.length || ids.length > CONTENT_CHANNELS.length) return false;
  const unique = new Set(ids);
  return unique.size === ids.length && [...unique].every(id => CONTENT_CHANNELS.includes(id));
}

export type ComposerTarget = 'blog' | 'blog_insta' | 'configured';

export function composerChannels(target: ComposerTarget, configured: ChannelId[]): ChannelId[] {
  if (target === 'blog') return ['naver_blog'];
  if (target === 'blog_insta') return ['naver_blog', 'instagram'];
  return validDraftChannels(configured) ? [...configured] : [];
}

/** 응답 순서는 보장되지 않는다. 채널별로 한 건씩, 실제 준비 화면에서 열 수 있는 UUID여야 한다. */
export function matchesDraftReceipt(requested: ChannelId[], posts: unknown): boolean {
  if (!validDraftChannels(requested) || !Array.isArray(posts) || posts.length !== requested.length) return false;
  const missing = new Set(requested);
  const ids = new Set<string>();
  for (const post of posts) {
    if (!post || typeof post.id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(post.id)
      || ids.has(post.id.toLowerCase()) || !missing.delete(post.engineChannel)
      || CHANNEL_TO_POST[post.engineChannel as ChannelId] !== post.channel || post.status !== 'draft'
      || typeof post.reviewRequired !== 'boolean') return false;
    ids.add(post.id.toLowerCase());
  }
  return missing.size === 0;
}

export function generationOutcome(
  expectedStore: string, requested: ChannelId[], response: unknown,
): 'saved' | 'review' | 'unconfirmed' {
  const result = response as { storeId?: unknown; posts?: unknown; count?: unknown; reviewRequired?: unknown } | null;
  if (result?.storeId !== expectedStore || result.count !== requested.length
    || !Array.isArray(result.posts) || !matchesDraftReceipt(requested, result.posts)) return 'unconfirmed';
  const review = result.posts.some(post => post.reviewRequired);
  if (review !== result.reviewRequired) return 'unconfirmed';
  return review ? 'review' : 'saved';
}
