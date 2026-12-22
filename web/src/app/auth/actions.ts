'use server';

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { safeAuthRedirect } from '@shared/auth-redirect';
import { mailOrigin } from '@shared/request-origin';
import { hasAuthSession, saveAccountPassword } from '@shared/auth-link';
import { createClient, isSupabaseConfigured } from '@/lib/supabase/server';

export type AuthState = { error?: string };

const NOT_READY = '지금은 로그인 연결을 확인하고 있어요. 잠시 후 다시 시도해주세요.';

export async function signInWithEmail(_prev: AuthState, formData: FormData): Promise<AuthState> {
  if (!isSupabaseConfigured) return { error: NOT_READY };
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  if (!email || !password) return { error: '이메일과 비밀번호를 입력하세요' };

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) return { error: translate(error.message) };
  if (!hasAuthSession({ data, error })) return { error: NOT_READY };
  redirect(safeAuthRedirect(formData.get('next')));
}

export async function signUpWithEmail(_prev: AuthState, formData: FormData): Promise<AuthState> {
  if (!isSupabaseConfigured) return { error: NOT_READY };
  const email = String(formData.get('email') ?? '').trim();
  const password = String(formData.get('password') ?? '');
  if (!email) return { error: '이메일을 입력하세요' };
  if (password.length < 6) return { error: '비밀번호는 6자 이상이어야 합니다' };

  const origin = mailOrigin(await headers());
  if (!origin) return { error: NOT_READY };
  const supabase = await createClient();
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { emailRedirectTo: `${origin}/auth/callback?next=/onboarding` },
  });
  if (error) return { error: translate(error.message) };
  // 확인메일 ON 프로젝트: 세션이 안 잡힘 → 온보딩으로 보내면 미들웨어가 튕김.
  // 세션 있으면(확인 OFF) 바로 온보딩, 없으면 "메일 확인" 안내.
  if (!data.user?.id) return { error: NOT_READY };
  if (!data.session) redirect('/signup?notice=check-email');
  if (!hasAuthSession({ data, error })) return { error: NOT_READY };
  redirect('/onboarding');
}

/** 카카오·구글 — Supabase 네이티브 OAuth. 프로바이더 미설정 시 크래시/날JSON 대신 안내로 폴백 */
export async function signInWithProvider(formData: FormData): Promise<void> {
  const provider = String(formData.get('provider') ?? '') as 'kakao' | 'google';
  const notice = `/login?notice=social-soon&p=${provider}`;
  if (!isSupabaseConfigured || !['kakao', 'google'].includes(provider)) redirect(notice);

  const origin = mailOrigin(await headers());
  if (!origin) redirect(notice);
  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider,
    // 브라우저 자동 리다이렉트 끄고 url만 받아, 프로바이더가 켜졌는지 서버서 먼저 확인
    options: { redirectTo: `${origin}/auth/callback?next=${encodeURIComponent(safeAuthRedirect(formData.get('next'), '/onboarding'))}`, skipBrowserRedirect: true },
  });
  if (error || !data?.url) redirect(notice);

  // 미설정 프로바이더는 authorize가 400(Unsupported provider) → 사용자 보내기 전 프로브.
  // (redirect는 NEXT_REDIRECT를 throw하므로 try 밖에서 호출)
  let enabled = true;
  try {
    const probe = await fetch(data.url, { redirect: 'manual', signal: AbortSignal.timeout(3500) });
    enabled = probe.status < 400; // 켜짐=302(프로바이더로), 꺼짐=400
  } catch {
    /* 프로브 실패(네트워크·타임아웃)는 통과시켜 실제 플로우에 맡김 */
  }
  if (!enabled) redirect(notice);
  redirect(data.url);
}

/** 네이버 — Supabase 미지원 → 커스텀 OAuth. 키 없으면 안내로 폴백 */
export async function signInWithNaver(): Promise<void> {
  if (!process.env.NAVER_CLIENT_ID) redirect('/login?notice=social-soon&p=naver');
  redirect('/auth/naver/start');
}

/**
 * 비밀번호 재설정 메일 발송.
 * 소셜 로그인이 아직 꺼져 있어 이메일이 유일한 진입 경로 → 비밀번호를 잊으면
 * 사장님이 영영 못 들어온다(파일럿에서 반드시 발생하는 상황).
 * 계정 존재 여부는 알려주지 않는다(계정 유무 탐색 방지) — 항상 같은 안내.
 */
export async function requestPasswordReset(_prev: AuthState, formData: FormData): Promise<AuthState> {
  if (!isSupabaseConfigured) return { error: NOT_READY };
  const email = String(formData.get('email') ?? '').trim();
  if (!email) return { error: '이메일을 입력하세요' };

  const origin = mailOrigin(await headers());
  if (!origin) return { error: NOT_READY };
  const supabase = await createClient();
  // 요청 접수와 메일 도착은 다르다. 계정 유무와 무관하게 같은 안내를 표시한다.
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${origin}/auth/callback?next=/reset-password`,
  });
  if (error) return { error: '재설정 메일 요청을 처리하지 못했어요. 잠시 후 다시 시도해주세요.' };
  redirect('/login?notice=reset-sent');
}

/** 메일 링크로 들어온 세션에서 새 비밀번호 저장 */
export async function updatePassword(expectedUserId: string, _prev: AuthState, formData: FormData): Promise<AuthState> {
  if (!isSupabaseConfigured) return { error: NOT_READY };
  const password = String(formData.get('password') ?? '');
  const confirm = String(formData.get('confirm') ?? '');
  const supabase = await createClient();
  const error = await saveAccountPassword(supabase.auth, expectedUserId, password, confirm);
  if (error) return { error };
  redirect('/dashboard');
}

export async function signOut(): Promise<void> {
  const supabase = await createClient();
  await supabase.auth.signOut();
  redirect('/');
}

function translate(msg: string): string {
  const m = msg.toLowerCase();
  if (m.includes('invalid login')) return '이메일 또는 비밀번호가 올바르지 않습니다';
  if (m.includes('email not confirmed')) return '먼저 메일함에서 가입 확인 링크를 열어주세요.';
  if (m.includes('signup') && m.includes('disabled')) return '현재 신규 가입을 받지 않고 있어요.';
  if (m.includes('already registered') || m.includes('already been registered')) return '이미 가입된 이메일입니다';
  if (m.includes('invalid') && m.includes('email')) return '이메일 형식이 올바르지 않습니다';
  if (m.includes('rate limit')) return '잠시 후 다시 시도해주세요';
  return '문제가 발생했습니다. 다시 시도해주세요';
}
