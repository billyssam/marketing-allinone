'use client';

import { useActionState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { signInWithEmail, signUpWithEmail, signInWithProvider, signInWithNaver, type AuthState } from '@/app/auth/actions';

const PROVIDER_LABEL: Record<string, string> = { kakao: '카카오', google: '구글', naver: '네이버' };

export function AuthForm({ mode, providers = [] }: { mode: 'login' | 'signup'; providers?: ('kakao' | 'google' | 'naver')[] }) {
  const action = mode === 'login' ? signInWithEmail : signUpWithEmail;
  const [state, formAction, pending] = useActionState<AuthState, FormData>(action, {});
  const params = useSearchParams();
  const notice = params.get('notice');
  const socialSoon = notice === 'social-soon';
  const checkEmail = notice === 'check-email';
  const resetSent = notice === 'reset-sent';
  const authFailed = mode === 'login' && params.has('error');
  const soonLabel = PROVIDER_LABEL[params.get('p') ?? ''] ?? '소셜';

  return (
    <div className="w-full max-w-sm">
      <Link href="/" className="mb-8 flex items-center gap-2.5">
        <span className="grid h-7 w-7 place-items-center rounded-md bg-[var(--color-amber)] font-mono text-[13px] font-semibold text-[var(--color-amber-ink)]">ㅁ</span>
        <span className="text-[15px] font-medium tracking-tight">마케팅올인원</span>
      </Link>

      <h1 className="h2">{mode === 'login' ? '다시 오셨네요.' : '초안부터 시작하세요.'}</h1>
      <p className="mt-2 text-[14px] text-[var(--color-fg-2)]">
        {mode === 'login' ? '사장님 계정으로 로그인하세요.' : '매장 정보를 등록하고 콘텐츠 초안부터 준비하세요.'}
      </p>

      {socialSoon && (
        <div className="mt-6 rounded-xl border border-[var(--color-hair-strong)] bg-[var(--color-panel-2)] p-3 text-[12.5px] text-[var(--color-fg-2)]">
          <b className="text-[var(--color-fg)]">{soonLabel} 로그인</b>은 곧 지원돼요. 지금은 <b className="text-[var(--color-amber)]">이메일</b>로 바로 시작하실 수 있어요.
        </div>
      )}

      {authFailed && (
        <p role="alert" className="mt-6 text-[13px] text-[var(--color-bad)]">
          로그인을 완료하지 못했어요. 다시 시도하거나 이메일로 로그인해주세요.
        </p>
      )}

      {checkEmail && (
        <div className="mt-6 rounded-xl border border-[var(--color-good)] bg-[var(--color-panel-2)] p-3.5 text-[12.5px] text-[var(--color-fg-2)]">
          <b className="text-[var(--color-good)]">메일함을 확인해주세요.</b> 확인 메일이 오면 가입을 요청한 브라우저에서 가장 최근 링크를 열어주세요. 이미 가입하셨다면 로그인해주세요.
        </div>
      )}

      {resetSent && (
        <div className="mt-6 rounded-xl border border-[var(--color-good)] bg-[var(--color-panel-2)] p-3.5 text-[12.5px] leading-relaxed text-[var(--color-fg-2)]">
          <b className="text-[var(--color-good)]">재설정 요청을 접수했어요.</b> 가입한 주소라면 메일함과 스팸함을 확인하고 요청한 브라우저에서 가장 최근 링크를 열어주세요.
        </div>
      )}

      {/* 소셜 로그인 — 카카오(1순위)·네이버·구글 */}
      {providers.length > 0 && <div className="mt-8 space-y-2.5">
        {providers.includes('kakao') && <form action={signInWithProvider}>
          <input type="hidden" name="next" value={params.get('next') ?? '/onboarding'} />
          <input type="hidden" name="provider" value="kakao" />
          <button type="submit" className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#fee500] py-3 text-[14px] font-medium text-[#3c1e1e] transition hover:brightness-95">
            <span className="font-black">K</span> 카카오로 {mode === 'login' ? '로그인' : '시작하기'}
          </button>
        </form>}
        <div className="grid grid-cols-2 gap-2.5">
          {providers.includes('naver') && <form action={signInWithNaver}>
            <button type="submit" className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#03c75a] py-3 text-[13px] font-medium text-white transition hover:brightness-95">
              <span className="font-black">N</span> 네이버
            </button>
          </form>}
          {providers.includes('google') && <form action={signInWithProvider}>
            <input type="hidden" name="next" value={params.get('next') ?? '/onboarding'} />
            <input type="hidden" name="provider" value="google" />
            <button type="submit" className="flex w-full items-center justify-center gap-2 rounded-xl border border-[var(--color-hair-strong)] bg-white py-3 text-[13px] font-medium text-[#1f1f1f] transition hover:brightness-95">
              <span className="font-black text-[#4285f4]">G</span> 구글
            </button>
          </form>}
        </div>
      </div>}

      {providers.length > 0 && <div className="my-5 flex items-center gap-3 text-[12px] text-[var(--color-fg-4)]">
        <span className="h-px flex-1 bg-[var(--color-hair)]" /> 또는 이메일 <span className="h-px flex-1 bg-[var(--color-hair)]" />
      </div>}

      <form action={formAction} className="mt-6 space-y-3">
        <input type="hidden" name="next" value={params.get('next') ?? '/dashboard'} />
        <label htmlFor="auth-email" className="block text-[13px] text-[var(--color-fg-2)]">이메일</label>
        <input id="auth-email" name="email" type="email" required placeholder="name@example.com" autoComplete="email"
          className="w-full rounded-xl border border-[var(--color-hair)] bg-[var(--color-panel)] px-4 py-3 text-[14px] outline-none transition focus:border-[var(--color-amber)]" />
        <label htmlFor="auth-password" className="block text-[13px] text-[var(--color-fg-2)]">비밀번호{mode === 'signup' ? ' · 6자 이상' : ''}</label>
        <input id="auth-password" name="password" type="password" required minLength={mode === 'signup' ? 6 : undefined} placeholder="비밀번호" autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
          className="w-full rounded-xl border border-[var(--color-hair)] bg-[var(--color-panel)] px-4 py-3 text-[14px] outline-none transition focus:border-[var(--color-amber)]" />

        {state.error && <p role="alert" className="text-[13px] text-[var(--color-bad)]">{state.error}</p>}

        <button type="submit" disabled={pending} className="btn-primary w-full rounded-xl py-3 text-[14px] font-medium disabled:opacity-60">
          {pending ? '처리 중…' : mode === 'login' ? '로그인' : '무료로 시작하기'}
        </button>

        {mode === 'signup' && (
          <p className="text-center text-[12px] leading-relaxed text-[var(--color-fg-2)]">
            가입하면 <Link href="/legal/terms" className="text-[var(--color-fg-3)] underline underline-offset-2 hover:text-[var(--color-fg-2)]">이용약관</Link>과{' '}
            <Link href="/legal/privacy" className="text-[var(--color-fg-3)] underline underline-offset-2 hover:text-[var(--color-fg-2)]">개인정보처리방침</Link>에 동의하게 됩니다.
          </p>
        )}
      </form>

      {/* 비밀번호 찾기 — 소셜 로그인이 켜지기 전엔 이메일이 유일 경로라 없으면 복구 불가 */}
      {mode === 'login' && (
        <p className="mt-4 text-center text-[12.5px]">
          <Link href="/forgot-password" className="text-[var(--color-fg-3)] underline underline-offset-2 hover:text-[var(--color-fg-2)]">
            비밀번호를 잊으셨나요?
          </Link>
        </p>
      )}

      <p className="mt-6 text-center text-[13px] text-[var(--color-fg-3)]">
        {mode === 'login' ? (
          <>계정이 없으신가요? <Link href="/signup" className="text-[var(--color-amber)] hover:underline">회원가입</Link></>
        ) : (
          <>이미 계정이 있으신가요? <Link href="/login" className="text-[var(--color-amber)] hover:underline">로그인</Link></>
        )}
      </p>
    </div>
  );
}
