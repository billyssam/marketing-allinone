'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { finishAuthLink } from '@shared/auth-link';

/**
 * 이메일 링크(초대·비밀번호 재설정) 마무리 화면.
 *
 * Supabase 메일 링크는 토큰을 **URL 해시**(`#access_token=…`)로 준다.
 * 해시는 서버로 전송되지 않아 콜백 라우트에서는 볼 수 없다 —
 * 그래서 초대 링크를 누른 사장님이 로그인 화면으로 튕기고 있었다(리허설 실측).
 * 여기서 브라우저가 해시를 읽어 세션을 세우고 원래 목적지로 보낸다.
 */
export default function AuthFinishPage() {
  const started = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = new URLSearchParams(window.location.search);
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    // SDK 초기화 전에 주소에서 제거한다. 실패한 경우에도 해시가 남지 않는다.
    window.history.replaceState(window.history.state, '', window.location.pathname);
    void finishAuthLink(params, hash, (tokens) => createClient().auth.setSession(tokens))
      .then((result) => {
        if (result.next !== undefined) window.location.replace(result.next);
        else setError(result.error);
      });
  }, []);

  return (
    <main className="flex min-h-[100dvh] items-center justify-center px-5">
      <div className="w-full max-w-sm text-center">
        {error ? (
          <>
            <h1 role="alert" className="h2">{error}</h1>
            <div className="mt-6 flex flex-col gap-2.5">
              <Link href="/forgot-password" className="btn-primary rounded-full py-3 text-[14px] font-medium">
                비밀번호 재설정 메일 받기
              </Link>
              <Link href="/login" className="text-[13px] text-[var(--color-fg-3)] underline underline-offset-2">
                로그인으로 돌아가기
              </Link>
            </div>
          </>
        ) : (
          <p className="text-[14px] text-[var(--color-fg-2)]">로그인 중이에요…</p>
        )}
      </div>
    </main>
  );
}
