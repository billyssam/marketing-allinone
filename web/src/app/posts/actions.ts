'use server';

import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { plainTextHtml } from '@shared/post-edit';
import { checkPosts } from '@shared/content-engine/quality';
import { prepareMode, undoPublication, validPostVersion, writePostVersion, POST_CONFLICT } from '@shared/publication-proof';

type SaveResult = { ok: true; updatedAt: string } | { ok: false; error: string };

/**
 * 발행 취소 — "완료를 눌렀지만 실제로는 안 올린" 경우를 되돌린다.
 *
 * 사용자가 확인한 발행 기록만 되돌린다. 외부 서비스의 글을 삭제하지 않는다.
 */
export async function unpublishPost(postId: string, updatedAt: string): Promise<SaveResult> {
  if (!validPostVersion(updatedAt)) return { ok: false, error: POST_CONFLICT };
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: '로그인이 필요합니다' };

  const { data: current, error } = await supabase.from('posts')
    .select('status,metadata,updated_at').eq('id', postId).maybeSingle();
  if (error) return { ok: false, error: '글 상태를 읽지 못했어요. 다시 시도해주세요.' };
  if (!current) return { ok: false, error: '글을 찾을 수 없어요.' };
  if (current.status !== 'published') return { ok: false, error: POST_CONFLICT };
  const result = await writePostVersion(supabase, postId, current, updatedAt, undoPublication(current.metadata));
  if (!result.ok) return result;
  revalidatePath('/posts');
  revalidatePath('/dashboard');
  revalidatePath('/prepare');
  return result;
}

/**
 * 초안 손보기 — 사장님이 붙여넣기 전에 제목·본문을 직접 고친다.
 *
 * 왜 필요한가: 지금은 초안이 마음에 안 들 때 **할 수 있는 게 아무것도 없다.**
 * 고칠 수도, 그 자리에서 다시 만들 수도 없다(컴포저는 각도·주제를 골라 새로 만드는 다른 흐름이다).
 * "AI가 쓴 걸 그대로 올리라"는 요구는 사장님이 가장 거부감을 갖는 지점이고,
 * 파일럿 첫날 확실히 나올 요구다.
 *
 * 왜 재생성이 아니라 편집부터인가: 재생성은 Gemini 무료 한도(flash 20/일)를 쓴다.
 * 실제로 오늘도 소진돼 lite로 강등됐다. 사장님이 몇 번만 눌러도 그날 다른 매장 글이 나빠진다.
 * 편집은 비용이 0이고, "가격 하나만 고칠게" 같은 대부분의 요구를 그대로 해결한다.
 *
 * ⚠️ 로그인+소유 확인을 거친다(RLS가 owner 기준으로 막는다). 발행된 글은 고치지 않는다 —
 *    이미 나간 글을 여기서 바꾸면 기록과 실제가 어긋난다.
 */
export async function updatePostDraft(
  postId: string,
  patch: { title?: string | null; bodyPlain?: string },
  updatedAt: string,
): Promise<SaveResult> {
  if (!validPostVersion(updatedAt)) return { ok: false, error: POST_CONFLICT };
  if (!patch || (patch.title === undefined && patch.bodyPlain === undefined)
    || (patch.title != null && typeof patch.title !== 'string')
    || (patch.bodyPlain !== undefined && typeof patch.bodyPlain !== 'string')) {
    return { ok: false, error: '수정 내용을 확인해주세요.' };
  }
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: '로그인이 필요합니다' };

  const body = patch.bodyPlain?.trim();
  if (body !== undefined && !body) return { ok: false, error: '본문은 비울 수 없어요' };
  if (body && body.length > 20000) return { ok: false, error: '본문이 너무 깁니다' };

  if (patch.title && patch.title.trim().length > 120) return { ok: false, error: '제목은 120자 이내로 입력해주세요.' };
  const title = patch.title === undefined ? undefined : (patch.title ?? '').trim() || null;

  const { data: current, error: readError } = await supabase.from('posts')
    .select('status,title,body_plain,channel,metadata,updated_at,stores(name)').eq('id', postId).maybeSingle();
  if (readError) return { ok: false, error: '초안 상태를 확인하지 못했어요.' };
  if (!current) return { ok: false, error: '초안을 찾을 수 없어요.' };
  if (updatedAt !== current.updated_at) return { ok: false, error: POST_CONFLICT };
  if (current.status === 'sent_to_owner' || prepareMode(current.status, current.metadata?.reviewRequired) === 'blocked') {
    return { ok: false, error: '이 글은 수정할 수 없어요.' };
  }
  const store = current.stores as unknown as { name?: string } | null;
  const quality = checkPosts([{ channel: current.channel, title: title === undefined ? current.title : title,
    bodyPlain: body ?? current.body_plain }], store?.name ?? '', { storeHasFacts: false });
  if (quality.some((issue) => issue.severity === 'critical')) {
    return { ok: false, error: '본문의 계절·표현·내용을 다시 확인해주세요. 확인이 필요한 표현이 남아 있어요.' };
  }

  const result = await writePostVersion(supabase, postId, current, updatedAt, {
    ...(title !== undefined ? { title } : {}),
    ...(body ? { body_plain: body, body_html: plainTextHtml(body) } : {}),
    ...(current.status === 'failed' ? { status: 'draft' } : {}),
    metadata: { ...current.metadata, quality, reviewRequired: false, reviewedAt: new Date().toISOString() },
  });
  if (!result.ok) return result;
  revalidatePath('/posts');
  revalidatePath('/dashboard');
  revalidatePath('/prepare');
  return result;
}
