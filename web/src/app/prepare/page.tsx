'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { withJosa } from '@shared/korean';
import { plainTextHtml } from '@shared/post-edit';
import { prepareMode, validPostVersion, POST_CONFLICT } from '@shared/publication-proof';
import { DAANGN_PUBLICATION, daangnPublicationText } from '@shared/channels/daangn-publication';
import { updatePostDraft } from '@/app/posts/actions';
import { detectExtension, sendDraftToExtension, isOneClickChannel, ONE_CLICK_LABEL, type OneClickChannel } from '@/lib/extension';

type Step = 'title' | 'body' | 'tags' | 'done';

interface Draft {
  reviewRequired?: boolean;
  qualityNotes?: string[];
  status: string;
  updatedAt: string;
  title: string;
  bodyHtml: string;
  bodyPlain: string;
  tags: string[];
  storeName: string;
  channel?: string;
}

// 채널별 붙여넣기 특성 — 캡션형(제목·태그 없음), 태그 필드 유무, 열 앱
/**
 * appHref = 실제 이동 주소(항상 https — JS가 죽어도 최소한 웹은 열린다).
 * appScheme = 앱이 설치돼 있으면 먼저 시도할 커스텀 스킴.
 *   커스텀 스킴만 두면 앱 미설치·인앱 브라우저 차단 시 **아무 일도 안 일어나** 사장님이 막힌다.
 */
const CH_META: Record<string, { caption: boolean; hasTags: boolean; appHref: string; appScheme?: string; appLabel: string; targetName: string }> = {
  blog: { caption: false, hasTags: true, appHref: 'https://m.blog.naver.com', appScheme: 'naverblog://write', appLabel: '네이버 블로그 앱 열기', targetName: '블로그' },
  instagram: { caption: true, hasTags: false, appHref: 'https://www.instagram.com', appScheme: 'instagram://app', appLabel: '인스타그램 앱 열기', targetName: '인스타그램' },
  threads: { caption: true, hasTags: false, appHref: 'https://www.threads.com', appLabel: '스레드 열기', targetName: '스레드' },
  facebook: { caption: true, hasTags: false, appHref: 'https://www.facebook.com', appLabel: '페이스북 열기', targetName: '페이스북' },
  google_gbp: { caption: true, hasTags: false, appHref: 'https://business.google.com/posts', appLabel: '구글 비즈니스 열기', targetName: '구글 비즈니스' },
  // 플레이스 '소식'·당근 '동네홍보'·밴드·카카오채널 — 모두 제목 없는 단일 텍스트 입력
  naver_place: { caption: true, hasTags: false, appHref: 'https://new.smartplace.naver.com/', appLabel: '스마트플레이스 열기', targetName: '플레이스 소식' },
  danggeun: { caption: true, hasTags: false, appHref: DAANGN_PUBLICATION.entryUrl, appLabel: '당근비즈니스 열기', targetName: '당근 비즈프로필 소식' },
  naver_band: { caption: true, hasTags: false, appHref: 'https://band.us/', appLabel: '밴드 열기', targetName: '밴드' },
  kakao_channel: { caption: true, hasTags: false, appHref: 'https://center-pf.kakao.com/', appLabel: '카카오 채널 관리자 열기', targetName: '카카오 채널' },
};
function metaFor(channel?: string) {
  return CH_META[channel ?? 'blog'] ?? CH_META.blog;
}
// 캡션형(인스타·스레드)=단일 붙여넣기, 태그필드 없으면 태그 스텝 제외
function flowFor(channel?: string): Step[] {
  const m = metaFor(channel);
  if (m.caption) return ['body'];
  return m.hasTags ? ['title', 'body', 'tags'] : ['title', 'body'];
}

const STEP_INFO: Record<Step, { label: string; hint: string; cta: string }> = {
  // "앱에서 ~하세요"는 이미 앱에 있다는 전제라 어떻게 가는지가 빠진다 → "앱을 열고"로 행동을 유도
  title: { label: '제목', hint: '아래 버튼으로 앱을 열고, 제목 칸을 길게 눌러 붙여넣으세요.', cta: '다음 · 본문' },
  body: { label: '본문', hint: '앱으로 돌아가 본문 칸을 길게 눌러 붙여넣으세요.', cta: '다음 · 태그' },
  tags: { label: '태그', hint: '앱으로 돌아가 태그 입력칸에 붙여넣으세요.', cta: '완료' },
  done: { label: '완료', hint: '이제 앱에서 발행 버튼만 누르면 끝이에요.', cta: '닫기' },
};

class DraftLoadError extends Error {}

async function readDraft(postId: string): Promise<Draft> {
  const post = encodeURIComponent(postId);
  const r = await fetch(`/api/prepare?post=${post}`, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (r.status === 401) {
    window.location.assign('/login?next=' + encodeURIComponent('/prepare?post=' + post));
    throw new DraftLoadError('로그인이 필요해요.');
  }
  if (r.status === 404) throw new DraftLoadError('초안을 찾을 수 없어요.');
  if (r.status === 409) throw new DraftLoadError('이 글은 붙여넣을 수 없어요. 목록에서 상태를 확인해주세요.');
  if (!r.ok) throw new DraftLoadError('초안을 불러오지 못했어요. 목록에서 다시 열어주세요.');
  const d: Draft = await r.json();
  if (!validPostVersion(d.updatedAt) || prepareMode(d.status, d.reviewRequired) === 'blocked') throw new DraftLoadError(POST_CONFLICT);
  return d;
}

function PrepareInner() {
  const postId = useSearchParams().get('post');
  return <PostSteps key={postId} postId={postId} />;
}

function PostSteps({ postId }: { postId: string | null }) {
  const active = useRef(false);
  const copySequence = useRef(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [step, setStep] = useState<Step>('title');
  const [copied, setCopied] = useState(false);
  const [publication, setPublication] = useState({ saving: false, confirmed: false, error: '' });
  const [externalUrl, setExternalUrl] = useState('');
  /** 마지막 (자동)복사가 실제로 성공했는지 — 실패면 "탭하여 복사"로 정직하게 안내 */
  const [copyOk, setCopyOk] = useState(false);
  /** 이번 단계에서 앱을 한 번이라도 열었는지 — 열기 전엔 '앱 열기', 다녀온 뒤엔 '다음'을 강조 */
  const [visited, setVisited] = useState(false);
  const [desktop, setDesktop] = useState(false);
  useEffect(() => {
    setDesktop(!/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) &&
      !(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
  }, []);
  const [status, setStatus] = useState<{ tone: 'ok' | 'wait' | 'err'; msg: string }>({
    tone: 'wait',
    msg: '초안을 불러오는 중…',
  });
  /**
   * 확장(네이버 블로그 원클릭) 상태.
   * 있으면 붙여넣기 3단계를 건너뛰고 에디터에 직접 채운다. 없으면 아무것도 안 뜬다.
   */
  const [oneClick, setOneClick] = useState<{ available: boolean; sending: boolean; error: string }>({
    available: false, sending: false, error: '',
  });
  useEffect(() => {
    let alive = true;
    void detectExtension().then((r) => {
      if (alive) setOneClick((s) => ({ ...s, available: r.installed }));
    });
    return () => { alive = false; };
  }, []);

  async function stillCurrent(d: Draft) {
    if (!postId || !active.current) return false;
    try {
      const latest = await readDraft(postId);
      if (latest.updatedAt === d.updatedAt && latest.status === d.status && prepareMode(latest.status, latest.reviewRequired) === 'copy') {
        return active.current;
      }
      throw new Error(POST_CONFLICT);
    } catch {
      if (active.current) setStatus({ tone: 'err', msg: '현재 초안 상태를 확인할 수 없어요. 목록에서 다시 열어주세요.' });
      return false;
    }
  }

  async function sendToBlog() {
    if (!draft || prepareMode(draft.status, draft.reviewRequired) !== 'copy' || !isOneClickChannel(draft.channel)
      || oneClick.sending || saving || editing) return;
    setOneClick((s) => ({ ...s, sending: true, error: '' }));
    if (!await stillCurrent(draft)) return;
    const res = await sendDraftToExtension({
      postId: postId ?? '',
      channel: draft.channel,
      title: draft.title ?? '',
      bodyHtml: draft.bodyHtml ?? draft.bodyPlain ?? '',
      bodyPlain: draft.bodyPlain ?? '',
      tags: draft.tags,
      storeName: draft.storeName,
    });
    setOneClick((s) => ({ ...s, sending: false, error: res.ok ? '' : (res.error ?? '전달 실패') }));
    // 성공하면 확장이 해당 화면을 열고 채운다 — 여기서는 완료 처리만 안내한다
  }

  /** 손보기 — 초안이 마음에 안 들 때 그대로 올리게 두지 않는다(파일럿 첫날 확실히 나올 요구) */
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState('');
  const [reviewBody, setReviewBody] = useState<string | undefined>();
  const [reviewTitle, setReviewTitle] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [editErr, setEditErr] = useState('');

  async function saveEdit() {
    if (!draft || !postId || saving) return;
    const text = editText.trim();
    if (!text) return;
    setSaving(true);
    setEditErr('');
    const patch = step === 'title' ? { title: text } : { bodyPlain: text };
    const res = await updatePostDraft(postId, patch, draft.updatedAt)
      .catch(() => ({ ok: false as const, error: '목록에서 저장 결과를 확인해주세요.' }));
    if (!active.current) return;
    setSaving(false);
    if (!res.ok) {
      setEditErr(res.error ?? '저장하지 못했어요');
      return;
    }
    // 화면·클립보드를 고친 내용으로 즉시 맞춘다 — 저장만 되고 옛 글이 복사되면 최악이다
    const next = { ...draft, updatedAt: res.updatedAt,
      ...(step === 'title' ? { title: text } : { bodyPlain: text, bodyHtml: plainTextHtml(text) }) };
    setDraft(next);
    setEditing(false);
    await copyCurrent(step, next, true);
  }

  // 현재 단계에서 붙여넣을 전체 텍스트
  function contentFor(s: Step, d: Draft | null): string {
    if (!d) return '';
    if (s === 'title') return d.title ?? '';
    if (s === 'body') {
      if (d.channel === 'danggeun') return daangnPublicationText(d);
      // 단일 필드 채널(페북·구글)이고 제목이 따로 있으면 제목+본문 한 번에 붙이기
      const m = metaFor(d.channel);
      if (m.caption && d.title) return `${d.title}\n\n${d.bodyPlain ?? ''}`;
      return d.bodyPlain ?? '';
    }
    if (s === 'tags') return d.tags.map((t) => `#${t}`).join(' ');
    return '';
  }

  async function copyCurrent(s: Step, d: Draft | null, fresh = false) {
    if (!d || !active.current || prepareMode(d.status, d.reviewRequired) !== 'copy') return;
    const sequence = ++copySequence.current;
    setCopyOk(false);
    setCopied(false);
    const text = contentFor(s, d);
    if (!text) return;
    const valid = fresh ? undefined : stillCurrent(d).then((ok) => ok && active.current && sequence === copySequence.current);
    const ok = await copyToClipboard(text, valid);
    if (sequence !== copySequence.current || !active.current) return;
    setCopyOk(ok);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  }

  useEffect(() => {
    if (!postId) {
      setStatus({ tone: 'err', msg: '잘못된 접근이에요. 대시보드에서 초안의 [붙여넣기 →]를 다시 눌러주세요.' });
      return;
    }
    let cancelled = false;
    active.current = true;
    readDraft(postId)
      .then((d: Draft) => {
        if (cancelled) return;
        setDraft(d);
        const first = flowFor(d.channel)[0];
        setStep(first);
        // 로드 완료 = 즉시 상태 클리어. 자동복사는 베스트에포트(제스처 없으면
        // 브라우저가 거부/무한대기할 수 있어 status를 여기에 묶으면 로딩 필이 잔존)
        setStatus({ tone: 'ok', msg: '' });
        if (prepareMode(d.status, d.reviewRequired) === 'copy') void copyCurrent(first, d, true);
      })
      .catch((error) => {
        if (!cancelled) setStatus({ tone: 'err', msg: error instanceof DraftLoadError ? error.message : '초안을 불러오지 못했어요. 목록에서 다시 열어주세요.' });
      });
    return () => { cancelled = true; active.current = false; };
  }, [postId]);

  const flow = flowFor(draft?.channel);
  const isDone = step === 'done';
  const stepIdx = flow.indexOf(step);
  const isLastStep = stepIdx === flow.length - 1;

  async function advance() {
    if (!draft || editing || saving || isDone) return;
    if (stepIdx === -1 || isLastStep) {
      copySequence.current++;
      setStep('done');
      // 붙여넣기는 준비 단계다. 실제 게시 확인은 별도 버튼으로 저장한다.
      return;
    }
    const next = flow[stepIdx + 1];
    setStep(next);
    setVisited(false); // 새 단계는 다시 '앱 열기'부터 — 단계마다 붙여넣을 칸이 다르다
    await copyCurrent(next, draft);
  }

  const info = STEP_INFO[step];
  const channelMeta = metaFor(draft?.channel);
  const meta = desktop && (draft?.channel ?? 'blog') === 'blog'
    ? { ...channelMeta, appHref: 'https://blog.naver.com/GoBlogWrite.naver', appScheme: undefined, appLabel: '네이버 블로그 글쓰기 열기' }
    : channelMeta;
  const isDaangn = draft?.channel === 'danggeun';
  const stepLabel = isDaangn && step === 'body' ? '소식 내용' : meta.caption && step === 'body' ? '캡션' : info.label;
  const mobileHint = meta.caption
    ? isDone
      ? `이제 ${meta.targetName} 앱에서 게시 버튼만 누르면 끝이에요.`
      : `아래 버튼으로 ${withJosa(meta.targetName, '을를')} 열고, 새 게시물 캡션 칸에 길게 눌러 붙여넣으세요.`
    : info.hint;
  const hint = isDaangn
    ? isDone ? '당근에서 게시물이 실제로 보이는지 확인한 뒤 이 탭으로 돌아와주세요.'
      : '내용을 복사한 뒤 당근비즈니스에서 게시할 비즈프로필의 소식 작성 화면을 열어 붙여넣으세요.'
    : desktop
    ? isDone
      ? '외부 게시 화면에서 발행 버튼을 눌러주세요.'
      : `글쓰기 화면의 ${stepLabel} 칸을 클릭하고 Ctrl+V(맥은 ⌘+V)로 붙여넣으세요.`
    : mobileHint;
  const ctaLabel = isDone ? '닫기' : isLastStep ? '완료' : info.cta;

  const previewText = contentFor(step, draft);
  const previewClamped = previewText.length > 500 ? previewText.slice(0, 500) + '…' : previewText;

  async function confirmPublication() {
    if (!postId || !draft || prepareMode(draft.status, draft.reviewRequired) !== 'copy' || publication.saving || publication.confirmed) return;
    setPublication({ saving: true, confirmed: false, error: '' });
    try {
      const response = await fetch('/api/prepare', {
        signal: AbortSignal.timeout(15000),
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ post: postId, confirmed: true, externalUrl: externalUrl.trim(), updatedAt: draft.updatedAt }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok || !result.updated || !validPostVersion(result.updatedAt)) {
        setPublication({ saving: false, confirmed: false, error: result.error || '목록에서 저장 결과를 확인해주세요.' });
        return;
      }
      setDraft({ ...draft, status: 'published', updatedAt: result.updatedAt });
      setPublication({ saving: false, confirmed: true, error: '' });
    } catch {
      setPublication({ saving: false, confirmed: false, error: '저장 결과를 확인할 수 없어요. 다시 게시하지 말고 목록에서 확인해주세요.' });
    }
  }

  if (!draft || status.tone === 'err') return (
    <main className="mx-auto max-w-xl p-6">
      <p role={status.tone === 'err' ? 'alert' : 'status'}>{status.msg}</p>
      <Link className="block mt-4" href="/posts">초안 목록으로</Link>
    </main>
  );

  if (draft.reviewRequired) return (
    <main className="mx-auto max-w-xl p-6">
      <h1 className="text-xl font-semibold">게시 전에 초안을 확인해주세요</h1>
      <p className="my-4">내용과 문장 끝을 확인하고 필요한 부분을 고쳐주세요. 검토를 마칠 때까지 복사·게시 보조를 잠시 멈췄어요.</p>
      <ul>{draft.qualityNotes?.map((note, i) => <li key={i}>{note}</li>)}</ul>
      <label className="block mt-4">제목
        <input className="w-full border rounded p-3" value={reviewTitle ?? draft.title}
          maxLength={120} onChange={(e) => setReviewTitle(e.target.value)} />
      </label>
      <label className="block mt-4">본문
        <textarea className="w-full min-h-64 border rounded p-3" value={reviewBody ?? draft.bodyPlain}
          maxLength={20000} onChange={(e) => setReviewBody(e.target.value)} />
      </label>
      <button className="btn-primary mt-4 p-3 rounded" disabled={saving} onClick={async () => {
        if (!postId) return;
        setSaving(true); setEditErr('');
        try {
          const result = await updatePostDraft(postId, { title: reviewTitle ?? draft.title, bodyPlain: reviewBody ?? draft.bodyPlain }, draft.updatedAt);
          if (!result.ok) setEditErr(result.error ?? '저장하지 못했어요.');
          else if (active.current) window.location.reload();
        } catch { setEditErr('저장하지 못했어요. 다시 시도해주세요.'); }
        finally { setSaving(false); }
      }}>{saving ? '확인 중…' : '검토한 내용 저장'}</button>
      {editErr && <p role="alert">{editErr}</p>}
      <Link className="block mt-4" href="/posts">초안 목록으로</Link>
    </main>
  );

  return (
    <main className="mx-auto flex min-h-[100dvh] max-w-md flex-col px-5 pb-8 pt-10">
      {!!draft?.qualityNotes?.length && <aside className="mb-4 rounded border p-3 text-sm" aria-label="초안 품질 안내">
        {draft.qualityNotes.map((note, i) => <p key={i}>{note}</p>)}
      </aside>}
      {/* 헤더 */}
      <div className="flex items-center justify-between">
        <span className="eyebrow">{draft?.storeName ?? '붙여넣기 도우미'}</span>
        {!isDone && <span className="mono text-[11px] text-[var(--color-fg-3)]">STEP {stepIdx + 1} / {flow.length}</span>}
      </div>

      {/* 진행 세그먼트 */}
      <div className="mt-3 flex gap-1.5">
        {flow.map((s) => {
          const active = isDone || flow.indexOf(s) <= stepIdx;
          return (
            <span key={s} className="h-1 flex-1 rounded-full transition-colors duration-500"
              style={{ background: active ? 'var(--color-amber)' : 'var(--color-hair-strong)' }} />
          );
        })}
      </div>

      {isDaangn && (
        <aside aria-label="당근 소식 게시 안내" className="panel mt-5 rounded-[var(--radius)] p-4 text-[13px] leading-relaxed text-[var(--color-fg-2)]">
          <p className="font-medium text-[var(--color-fg)]">{DAANGN_PUBLICATION.limit}</p>
          <p className="mt-1">{DAANGN_PUBLICATION.limitHelp}</p>
          <a href={DAANGN_PUBLICATION.policyUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--color-amber)] underline">당근 공식 한도 안내</a>
          <p className="mt-3">{DAANGN_PUBLICATION.paymentPolicy}</p>
          <a href={DAANGN_PUBLICATION.paymentPolicyUrl} target="_blank" rel="noopener noreferrer" className="text-[var(--color-amber)] underline">당근 결제 정책 안내</a>
          {!isDone && <ol className="mt-3 list-decimal space-y-1 pl-5">{DAANGN_PUBLICATION.steps.map((text) => <li key={text}>{text}</li>)}</ol>}
          {!isDone && <p className="mt-2">로그인이나 비즈프로필 선택이 필요할 수 있어요. 업무 계정으로 앱에 로그인하면 기존 개인 계정이 로그아웃될 수 있으니 확인해주세요.</p>}
        </aside>
      )}

      {isDone ? (
        /* ── 완료 화면 ── */
        <div className="flex flex-1 flex-col items-center justify-center py-10 text-center">
          <div className="grid h-14 w-14 place-items-center rounded-full bg-[var(--color-good)]/12 text-[26px] text-[var(--color-good)]">✓</div>
          <h1 className="mt-5 text-[22px] font-semibold tracking-tight">{publication.confirmed ? '게시 확인을 저장했어요' : '게시 준비가 끝났어요'}</h1>
          <p className="mt-2 max-w-[18rem] text-[14px] leading-relaxed text-[var(--color-fg-2)]">
            {publication.confirmed ? '사장님이 게시를 확인한 기록이에요. 외부 서비스의 자동 검증은 아닙니다.' : `${hint} 게시를 마친 뒤 아래에서 확인해주세요.`}
          </p>
        </div>
      ) : (
        /* ── 단계 화면 ── */
        <div className="mt-8 flex-1">
          <h1 className="text-[26px] font-semibold tracking-tight">{stepLabel}</h1>
          <p className="mt-2.5 text-[14px] leading-relaxed text-[var(--color-fg-2)]">{hint}</p>

          {/* 확장이 깔려 있으면 **붙여넣기를 건너뛴다.** 제목·본문을 에디터에 직접 넣는다.
              (확장이 없으면 이 블록이 아예 안 뜨고 아래 3단계 흐름 그대로 — 설치를 강요하지 않는다) */}
          {oneClick.available && isOneClickChannel(draft?.channel) && (
            <button
              type="button"
              onClick={sendToBlog}
              disabled={oneClick.sending || saving || editing}
              className="btn-primary mt-6 w-full rounded-[var(--radius)] py-3.5 text-[15px] font-medium disabled:opacity-50"
            >
              {oneClick.sending ? '보내는 중…' : `⚡ ${ONE_CLICK_LABEL[draft.channel as OneClickChannel]}`}
            </button>
          )}
          {oneClick.error && (
            <p className="mt-2 text-[12.5px] text-[var(--color-bad)]">
              {oneClick.error} — 아래 순서대로 붙여넣으셔도 됩니다.
            </p>
          )}

          {/* 붙여넣을 내용 — 탭하면 다시 복사 (클립보드 유실 대비 핵심 안전장치) */}
          {draft && !editing && (
            <button
              type="button"
              onClick={() => copyCurrent(step, draft)}
              className="panel mt-4 block w-full rounded-[var(--radius-lg)] p-4 text-left transition hover:border-[var(--color-hair-strong)]"
            >
              <div className="mb-2 flex items-center gap-2.5">
                <span className="eyebrow" style={{ color: copied ? 'var(--color-good)' : 'var(--color-amber)' }}>
                  {copied ? '복사됨 ✓' : copyOk ? `${stepLabel} 복사됨` : `${stepLabel} · 탭하여 복사`}
                </span>
                <span className="h-px flex-1 bg-[var(--color-hair)]" />
                {/* 미복사 상태에선 좌측 라벨이 이미 '탭하여 복사'라 중복 문구 숨김 */}
                {copyOk && <span className="mono text-[10px] text-[var(--color-fg-4)]">탭하여 다시 복사</span>}
              </div>
              <p className="max-h-56 overflow-y-auto whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--color-fg-2)]">
                {previewClamped}
              </p>
            </button>
          )}

          {/* 손보기 — 마음에 안 드는 글을 그대로 올리게 두지 않는다.
              태그 단계는 목록이라 편집 대상에서 뺀다(제목·본문만). */}
          {draft && editing && (
            <div className="panel mt-4 rounded-[var(--radius-lg)] p-4">
              <div className="mb-2 flex items-center gap-2.5">
                <span className="eyebrow" style={{ color: 'var(--color-amber)' }}>{stepLabel} 고치기</span>
                <span className="h-px flex-1 bg-[var(--color-hair)]" />
              </div>
              <textarea
                aria-label={`${stepLabel} 수정`}
                maxLength={step === 'title' ? 120 : 20000}
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                rows={step === 'title' ? 2 : 12}
                className="w-full resize-y rounded-[var(--radius)] border border-[var(--color-hair-strong)] bg-[var(--color-bg)] p-3 text-[13px] leading-relaxed text-[var(--color-fg)] outline-none focus:border-[var(--color-amber)]"
              />
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={saveEdit}
                  disabled={saving || !editText.trim()}
                  className="btn-primary flex-1 rounded-full py-2.5 text-[14px] font-medium disabled:opacity-40"
                >
                  {saving ? '저장 중…' : '저장하고 복사'}
                </button>
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                    disabled={saving}
                  className="rounded-full border border-[var(--color-hair-strong)] px-5 text-[14px] text-[var(--color-fg-2)]"
                >
                  취소
                </button>
              </div>
              {editErr && <p className="mt-2 text-[12.5px] text-[var(--color-bad)]">{editErr}</p>}
            </div>
          )}

          {draft.status !== 'sent_to_owner' && !editing && step !== 'tags' && (
            <button
              type="button"
              onClick={() => {
                copySequence.current++;
                setEditErr('');
                setEditText(step === 'title' ? (draft.title ?? '') : (draft.bodyPlain ?? ''));
                setEditing(true);
              }}
              disabled={oneClick.sending}
              className="mt-2 w-full rounded-full border border-[var(--color-hair)] py-2 text-[12.5px] text-[var(--color-fg-3)] transition hover:text-[var(--color-fg)]"
            >
              마음에 안 들면 · 고쳐서 쓰기
            </button>
          )}
        </div>
      )}

      {/* 하단 CTA
          실제 순서는 [복사] → [앱 열기] → 앱에서 붙여넣기 → 돌아와서 [다음]인데,
          예전엔 [다음]이 주 버튼이고 앱 열기가 보조라 **먼저 눌러야 할 게 아래 흐리게** 있었다.
          제품을 만든 사람도 이 버튼이 뭔지 몰랐을 만큼 순서가 안 보였다(실측 피드백).
          → 앱에 다녀왔는지(visited)에 따라 강조를 넘긴다. */}
      {isDone ? (
        <div className="mt-8 space-y-2.5">
          {!publication.confirmed && (
            <>
              <a href={meta.appHref} target="_blank" rel="noopener noreferrer" className="block py-2 text-center text-[14px] text-[var(--color-amber)]">{meta.appLabel}</a>
              <label htmlFor="published-url" className="block text-[13px] text-[var(--color-fg-2)]">게시물 주소 · 선택</label>
              <input id="published-url" type="url" value={externalUrl} onChange={(event) => setExternalUrl(event.target.value)}
                placeholder="https://…" className="w-full rounded-xl border border-[var(--color-hair)] bg-[var(--color-panel)] px-4 py-3 text-[14px]" />
              <button type="button" onClick={confirmPublication} disabled={publication.saving}
                className="btn-primary w-full rounded-full py-3.5 text-[14px] font-medium disabled:opacity-50">
                {publication.saving ? '저장하는 중…' : `외부 ${desktop ? '화면' : '앱'}에서 게시했어요 · 확인 저장`}
              </button>
            </>
          )}
          {publication.error && <p role="alert" className="text-[13px] text-[var(--color-bad)]">{publication.error} <Link href="/posts" className="underline">글 목록 보기</Link></p>}
          <Link href="/dashboard" className="btn-primary block w-full rounded-full py-3.5 text-center text-[14px] font-medium">
            대시보드로 돌아가기
          </Link>
        </div>
      ) : (
        <div className="mt-8 space-y-2.5">
          <a
            href={meta.appHref}
            target={desktop || isDaangn ? '_blank' : undefined}
            rel={desktop || isDaangn ? 'noopener noreferrer' : undefined}
            onClick={(e) => {
              setVisited(true);
              if (!meta.appScheme) return; // https만 있는 채널은 기본 동작(앱 있으면 OS가 앱으로 연다)
              e.preventDefault();
              openAppWithFallback(meta.appScheme, meta.appHref);
            }}
            className={
              visited
                ? 'block w-full rounded-full border border-[var(--color-hair-strong)] py-3.5 text-center text-[13.5px] font-medium text-[var(--color-fg-2)] transition hover:text-[var(--color-fg)]'
                : 'block w-full rounded-full bg-[var(--color-amber)] py-3.5 text-center text-[14px] font-medium text-[var(--color-amber-ink)] transition hover:brightness-105'
            }
          >
            {visited ? `${meta.appLabel} (다시)` : `1. ${meta.appLabel}`}
          </a>
          <button
            type="button"
            onClick={advance}
            disabled={!draft || editing || saving}
            className={
              visited
                ? 'w-full rounded-full bg-[var(--color-amber)] py-3.5 text-[14px] font-medium text-[var(--color-amber-ink)] transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-40'
                : 'w-full rounded-full border border-[var(--color-hair-strong)] py-3.5 text-[13.5px] font-medium text-[var(--color-fg-2)] transition hover:text-[var(--color-fg)] disabled:cursor-not-allowed disabled:opacity-40'
            }
          >
            2. 붙여넣었어요 · {ctaLabel.replace(/^다음 · /, '')}
          </button>
        </div>
      )}
    </main>
  );
}

export default function PreparePage() {
  return (
    <Suspense fallback={<main className="mx-auto max-w-md px-5 pt-10 text-[13px] text-[var(--color-fg-3)]">불러오는 중…</main>}>
      <PrepareInner />
    </Suspense>
  );
}

/**
 * 앱 스킴을 먼저 시도하고, 앱이 열리지 않으면 웹으로 폴백.
 * 앱이 실제로 열리면 페이지가 백그라운드로 가면서 visibilitychange가 발생 → 폴백 취소.
 * (앱 미설치·인앱 브라우저 스킴 차단 시 "눌렀는데 아무 일도 없음"을 막는 게 목적)
 */
function openAppWithFallback(scheme: string, webUrl: string) {
  let left = false;
  const onHide = () => {
    left = true;
  };
  document.addEventListener('visibilitychange', onHide, { once: true });
  window.setTimeout(() => {
    document.removeEventListener('visibilitychange', onHide);
    if (!left && !document.hidden) window.location.href = webUrl;
  }, 1200);
  window.location.href = scheme;
}

/** 성공 여부를 돌려준다 — 제스처 없는 자동복사는 모바일에서 흔히 거부되므로 UI가 정직해야 함 */
async function copyToClipboard(text: string, valid?: Promise<boolean>): Promise<boolean> {
  // 모바일에서도 클릭 이벤트 안에서 복사를 시작하되, 서버의 현재 버전 확인이 끝나야 내용을 넘긴다.
  if (valid && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    const blob = valid.then((ok) => {
      if (!ok) throw new Error(POST_CONFLICT);
      return new Blob([text], { type: 'text/plain' });
    });
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      return true;
    } catch {
      // ClipboardItem을 지원하지 않는 경우에도 실패한 검증은 우회하지 않는다.
      await blob.catch(() => undefined);
    }
  }
  if (valid && !await valid) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { return document.execCommand('copy'); }
      finally { ta.remove(); }
    } catch {
      return false;
    }
  }
}
