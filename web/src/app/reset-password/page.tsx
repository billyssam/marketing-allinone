import Link from 'next/link';
import { updatePassword } from '@/app/auth/actions';
import { createClient, isSupabaseConfigured } from '@/lib/supabase/server';
import { ResetPasswordForm } from './reset-form';

export default async function ResetPasswordPage() {
  if (isSupabaseConfigured) {
    const supabase = await createClient();
    const { data: { user }, error } = await supabase.auth.getUser();
    // 폼을 열었을 때 확인한 계정과 제출 시점 계정이 같아야 한다.
    if (!error && user?.id) return <ResetPasswordForm saveAction={updatePassword.bind(null, user.id)} />;
  }

  return (
    <main className="flex min-h-[100dvh] items-center justify-center px-5">
      <div className="w-full max-w-sm text-center">
        <h1 className="h2">재설정 링크를 확인할 수 없어요.</h1>
        <p className="mt-3 text-[14px] text-[var(--color-fg-2)]">
          요청한 브라우저에서 가장 최근 메일의 링크를 열어주세요. 만료됐다면 새 메일을 요청해주세요.
        </p>
        <Link href="/forgot-password" className="btn-primary mt-6 block rounded-full py-3 text-[14px]">
          재설정 메일 다시 받기
        </Link>
      </div>
    </main>
  );
}
