'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { CHANNELS, type ChannelId } from '@shared/channels/registry';
import { composerChannels, type ComposerTarget } from '@shared/draft-receipt';
import { submitManualDraft } from '@/lib/manual-generation';

const LENGTHS: { v: 'short' | 'medium' | 'long'; l: string }[] = [
  { v: 'short', l: '짧게' },
  { v: 'medium', l: '보통' },
  { v: 'long', l: '길게' },
];

const TARGETS: { v: ComposerTarget; l: string }[] = [
  { v: 'blog', l: '블로그' },
  { v: 'blog_insta', l: '블로그 + 인스타' },
  { v: 'configured', l: '설정한 초안 채널 전체' },
];

export interface ComposerAngle {
  key: string;
  label: string;
  directive: string;
}

/**
 * 업종별 주제 예시 — 사장님이 매일 보는 자리라 남의 업종 예시가 떠 있으면 안 된다.
 * (카페 예시 "신메뉴 대추라떼 출시"가 미용실·헬스장 사장님에게도 그대로 보이고 있었다)
 */
const TOPIC_EXAMPLE: Record<string, string> = {
  메뉴: '신메뉴 대추라떼 출시',
  상품: '여름 신상 입고 소식',
  시술: '이달의 추천 시술',
  프로그램: '여름 단기 프로그램 오픈',
};

/** 오늘 글 컴포저 — 각도·주제·길이·채널 선택 → /api/generate → posts 저장 → 새로고침 */
export function GenerateButton({
  storeId,
  configuredChannels,
  angles = [],
  offeringWord = '메뉴',
}: {
  storeId: string;
  configuredChannels: ChannelId[];
  angles?: ComposerAngle[];
  /** 업종별 판매 항목 명사(메뉴/상품/시술/프로그램) — 예시 문구를 맞춘다 */
  offeringWord?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [angle, setAngle] = useState('');
  const [pickedAngle, setPickedAngle] = useState<string>(''); // 선택된 각도 key
  const [length, setLength] = useState<'short' | 'medium' | 'long'>('medium');
  const [target, setTarget] = useState<ComposerTarget>('blog');
  const channels = composerChannels(target, configuredChannels);
  const busy = useRef(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState('');

  async function generate() {
    if (busy.current || !channels.length) return;
    busy.current = true;
    setLoading(true);
    setError(null);
    setSaved('');
    try {
      // 직접 입력한 주제 우선 → 없으면 선택한 각도 지시문 → 없으면 자동(매장 정보 기반)
      const picked = angles.find((a) => a.key === pickedAngle);
      const angleValue = angle.trim() || picked?.directive || undefined;
      const result = await submitManualDraft({ storeId, channels, angle: angleValue, targetLength: length });
      if (result.saved === undefined) { setError(result.error); return; }
      setSaved(result.saved);
      setOpen(false);
      setAngle('');
      setPickedAngle('');
      setTarget('blog');
      router.refresh();
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  return (
    <div className="relative">
      <button
        type="button"
        disabled={loading}
        onClick={() => { setOpen((o) => !o); setError(null); setSaved(''); }}
        className="btn-primary rounded-full px-5 py-2.5 text-[13px] font-medium"
      >
        오늘 글 생성
      </button>
      {saved && <p role="status" className="mt-1 max-w-[48vw] text-xs text-[var(--color-fg-2)]">
        {saved} <Link href="/posts" className="underline">목록 보기</Link>
      </p>}

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => !loading && setOpen(false)} />
          <fieldset disabled={loading} aria-busy={loading} aria-label="오늘 글 생성 설정" className="panel fixed left-1/2 top-1/2 z-50 max-h-[80dvh] w-[min(288px,90vw)] min-w-0 -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[var(--radius-lg)] p-4 shadow-2xl sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:translate-x-0 sm:translate-y-0">
            <div className="eyebrow">오늘 뭘 알릴까요?</div>

            {/* 각도 칩 — 업종별 오늘의 방향을 탭 한 번으로(직접 입력도 가능) */}
            {angles.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {angles.map((a) => {
                  const on = pickedAngle === a.key;
                  return (
                    <button
                      key={a.key}
                      type="button"
                      title={a.directive}
                      onClick={() => setPickedAngle(on ? '' : a.key)}
                      className={`rounded-full border px-2.5 py-1 text-[11.5px] transition ${on ? 'border-[var(--color-amber)] bg-[var(--color-amber)] font-medium text-[var(--color-amber-ink)]' : 'border-[var(--color-hair-strong)] text-[var(--color-fg-2)] hover:text-[var(--color-fg)]'}`}
                    >
                      {a.label}
                    </button>
                  );
                })}
              </div>
            )}

            <input
              value={angle}
              maxLength={2000}
              aria-label="직접 주제 쓰기"
              onChange={(e) => setAngle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.repeat && !loading) {
                  e.preventDefault();
                  void generate();
                }
              }}
              placeholder={`직접 주제 쓰기 (예: ${TOPIC_EXAMPLE[offeringWord] ?? TOPIC_EXAMPLE['메뉴']})`}
              className="mt-2 w-full rounded-xl border border-[var(--color-hair)] bg-[var(--color-panel)] px-3.5 py-2.5 text-[13.5px] outline-none focus:border-[var(--color-amber)]"
            />
            <p className="mt-1.5 text-[11px] text-[var(--color-fg-3)]">
              {angle.trim() ? '직접 쓴 주제로 만들어요.' : pickedAngle ? '선택한 각도로 만들어요.' : '비우면 매장 정보로 알아서 써드려요.'}
            </p>

            <div className="mt-3 flex gap-1.5">
              {LENGTHS.map((o) => (
                <button
                  key={o.v}
                  type="button"
                  onClick={() => setLength(o.v)}
                  className={`flex-1 rounded-lg py-2 text-[12px] font-medium transition ${length === o.v ? 'bg-[var(--color-fg)] text-[var(--color-bg)]' : 'border border-[var(--color-hair)] text-[var(--color-fg-2)] hover:text-[var(--color-fg)]'}`}
                >
                  {o.l}
                </button>
              ))}
            </div>

            <div className="mt-2 grid grid-cols-2 gap-1.5">
              {TARGETS.map((o) => (
                <button
                  key={o.v}
                  type="button"
                  aria-pressed={target === o.v}
                  disabled={o.v === 'configured' && !configuredChannels.length}
                  onClick={() => setTarget(o.v)}
                  className={`rounded-lg py-2 text-[12px] font-medium transition disabled:opacity-50 ${o.v === 'configured' ? 'col-span-2' : ''} ${target === o.v ? 'bg-[var(--color-fg)] text-[var(--color-bg)]' : 'border border-[var(--color-hair)] text-[var(--color-fg-2)] hover:text-[var(--color-fg)]'}`}
                >
                  {o.l}{o.v === 'configured' && configuredChannels.length > 0 ? ` · ${configuredChannels.length}곳` : ''}
                </button>
              ))}
            </div>
            {target === 'blog_insta' && (
              <p className="mt-1.5 text-[10.5px] text-[var(--color-fg-4)]">인스타 캡션·해시태그까지 인스타 말투로 함께 만들어요.</p>
            )}
            {target === 'configured' && channels.length > 0 && (
              <p className="mt-1.5 text-xs text-[var(--color-fg-2)]">
                {channels.map(id => CHANNELS.find(channel => channel.id === id)?.name).join(' · ')}용 초안만 저장해요. 게시하려면 직접 확인해주세요.
              </p>
            )}
            {!configuredChannels.length && <p className="mt-1.5 text-xs">채널 설정을 읽지 못했어요. 새로고침 후 다시 확인해주세요.</p>}

            <button
              type="button"
              onClick={generate}
              disabled={loading || !channels.length}
              className="btn-primary mt-3 w-full rounded-full py-2.5 text-[13px] font-medium disabled:opacity-60"
            >
              {loading ? '초안을 만드는 중…' : '생성하기'}
            </button>

            {error && <p role="alert" className="mt-2.5 text-[11.5px] leading-relaxed text-[var(--color-bad)]">
              {error} <Link href="/posts" className="underline">글 목록 보기</Link>
            </p>}
          </fieldset>
        </>
      )}
    </div>
  );
}
