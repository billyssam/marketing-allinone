import type { Metadata } from 'next';
import { verifyMetaReceipt } from '@shared/channels/meta-receipt';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: '데이터 삭제 안내',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
};

const channels = { meta: 'Instagram', facebook: 'Facebook', threads: 'Threads' };

export default async function DataDeletionPage({
  searchParams,
}: { searchParams: Promise<{ code?: string | string[] }> }) {
  const { code } = await searchParams;
  const receipt = typeof code === 'string' ? verifyMetaReceipt(code, {
    meta: process.env.META_APP_SECRET,
    facebook: process.env.FACEBOOK_APP_SECRET,
    threads: process.env.THREADS_APP_SECRET,
  }) : null;

  return (
    <main className="mx-auto max-w-2xl px-6 py-16">
      <span className="eyebrow">데이터 삭제</span>
      <h1 className="mt-3 text-[26px] font-semibold tracking-tight">연결 정보와 계정 데이터 삭제 안내</h1>
      <div className="mt-8 space-y-5 text-[14px] leading-relaxed text-[var(--color-fg-2)]">
        {receipt ? (
          <section className="panel px-5 py-4">
            <h2 className="text-[16px] font-semibold text-[var(--color-fg)]">{channels[receipt.kind]} 연결 정보 정리 완료</h2>
            <p className="mt-2">
              <time dateTime={new Date(receipt.completedAt).toISOString()}>
                {new Intl.DateTimeFormat('ko-KR', { dateStyle: 'long', timeStyle: 'medium', timeZone: 'Asia/Seoul' }).format(receipt.completedAt)}
              </time> (한국 시간) 기준으로 이 요청에 해당하는 연결 정보의 정리를 마쳤습니다.
            </p>
            {receipt.kind !== 'threads' && (
              <p className="mt-2">Instagram과 Facebook에서 같은 앱의 로그인 권한을 사용했다면 그 권한에 연결된 두 채널의 정보가 함께 정리됩니다.</p>
            )}
            <p className="mt-2">이 확인은 당시 요청 범위에만 적용됩니다. 이후 다시 연결한 채널과 서비스 계정, 매장 및 콘텐츠는 삭제 대상에 포함되지 않습니다.</p>
          </section>
        ) : code !== undefined ? (
          <p>이 확인 코드로는 처리 결과를 확인할 수 없습니다. 이전 방식으로 발급된 코드도 여기에 해당할 수 있습니다. 원래 받은 링크를 다시 열거나 아래 연락처로 처리 결과를 문의해 주세요.</p>
        ) : (
          <p>이 페이지는 삭제 방법을 안내합니다. 이 주소를 여는 것만으로 데이터가 삭제되거나 삭제 완료가 확인되지는 않습니다.</p>
        )}
        <section>
          <h2 className="text-[15px] font-semibold text-[var(--color-fg)]">Facebook·Threads 연결 해제</h2>
          <p className="mt-2">로그인 후 <a href="/channels" className="text-[var(--color-amber)] underline">채널 설정</a>에서 해당 채널의 연결 해제를 선택하세요. 저장된 접근 토큰·계정 식별자·만료 정보를 제거합니다. 외부 서비스의 앱 허용 권한은 해당 서비스 설정에서도 철회할 수 있습니다.</p>
          <p className="mt-2">연결 해제 후에도 이 서비스의 매장 정보와 콘텐츠 초안은 남습니다. 다른 채널의 연결 정보 삭제가 필요하거나 직접 해제가 어려우면 아래 연락처로 요청해 주세요.</p>
        </section>
        <section>
          <h2 className="text-[15px] font-semibold text-[var(--color-fg)]">전체 데이터 삭제</h2>
          <p className="mt-2">로그인 후 <a href="/settings" className="text-[var(--color-amber)] underline">설정 → 계정 삭제</a>에서 탈퇴하면 계정과 매장·콘텐츠·리뷰·단골 정보가 삭제됩니다. 되돌릴 수 없습니다.</p>
        </section>
        <section>
          <h2 className="text-[15px] font-semibold text-[var(--color-fg)]">삭제 요청과 처리 확인</h2>
          <p className="mt-2">직접 진행이 어려우면 <a href="mailto:billy5285@gmail.com" className="text-[var(--color-amber)] underline">billy5285@gmail.com</a>으로 요청해 주세요. 가입 이메일과 삭제를 원하는 채널을 알려주시고, 비밀번호·접근 토큰·인증코드는 보내지 마세요. 본인 확인 후 처리 결과를 안내합니다.</p>
        </section>
      </div>
      <a href="/" className="mt-10 inline-block text-[13px] text-[var(--color-amber)]">홈으로 →</a>
    </main>
  );
}
