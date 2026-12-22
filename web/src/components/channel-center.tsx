'use client';

import { useEffect, useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { AppHeader } from '@/components/app-header';
import { toggleChannel } from '@/app/channels/actions';
import { saveChannelKey, manageSocialConnection } from '@/app/channels/actions';
import { detectExtension } from '@/lib/extension';
import {
  canVerifyKey,
  KEY_CHANNELS,
  OAUTH_CHANNELS,
  READINESS_LABEL,
  READINESS_ORDER,
  WAITING_REASON,
  type Readiness,
} from '@shared/channels/readiness';
import type { ChannelId } from '@shared/channels/registry';

export interface ChannelRow {
  id: ChannelId;
  name: string;
  color: string;
  readiness: Readiness;
  selected: boolean;
  connected: boolean;
  /** 키가 실제로 저장돼 있는가 — "연결됨"과 다르다(연결만 켜고 키가 없을 수 있다) */
  hasKey: boolean;
  canRenew: boolean;
  made: number | null;
  posted: number | null;
  /** 이 채널로 글이 만들어지는가 — 아니면 실적 칸을 비운다(0으로 속이지 않게) */
  writesContent: boolean;
}

export function ChannelCenter({
  storeName,
  rows,
  recommended,
  bizLabel,
}: {
  storeName: string;
  rows: ChannelRow[];
  recommended: string[];
  bizLabel: string;
}) {
  const [list, setList] = useState(rows);
  const [busy, setBusy] = useState<ChannelId | null>(null);
  const [actionError, setActionError] = useState('');
  const [openKey, setOpenKey] = useState<ChannelId | null>(null);
  const [extInstalled, setExtInstalled] = useState<boolean | null>(null);
  const [saving, start] = useTransition();
  const [actionMessage, setActionMessage] = useState('');
  const router = useRouter();
  useEffect(() => { setList(rows); }, [rows]);

  useEffect(() => {
    void detectExtension().then((r) => setExtInstalled(r.installed));
  }, []);

  const grouped = useMemo(() => {
    const g: Record<Readiness, ChannelRow[]> = { oauth: [], ready: [], needsKey: [], waiting: [] };
    for (const r of list) g[r.readiness].push(r);
    // 추천 채널을 각 그룹 앞으로 — 사장님 업종에 맞는 것부터 보게
    for (const k of READINESS_ORDER) {
      g[k].sort((a, b) => Number(recommended.includes(b.id)) - Number(recommended.includes(a.id)));
    }
    return g;
  }, [list, recommended]);

  function onToggle(id: ChannelId, next: boolean) {
    if (busy !== null || saving) return;
    setActionError('');
    setActionMessage('');
    setBusy(id);
    start(async () => {
      try {
        const res = await toggleChannel(id, next);
        if (!res.ok) {
          setActionError(res.error ?? '채널 상태를 확인해주세요.');
          router.refresh();
          return;
        }
        setList((prev) => prev.map(r => r.id === id ? { ...r, selected: next } : r));
        setActionMessage(next ? '초안 채널을 추가했어요.' : '초안 채널 선택을 해제했어요.');
      } catch {
        setActionError('저장 결과를 확인하지 못했어요. 채널 상태를 다시 확인해주세요.');
        router.refresh();
      } finally { setBusy(null); }
    });
  }

  const readyCount = list.filter(row => row.writesContent && row.selected).length;
  const oauthCount = grouped.oauth.length;

  function onManage(id: ChannelId, operation: 'verify' | 'refresh' | 'disconnect') {
    if (busy !== null || saving) return;
    setBusy(id); setActionError(''); setActionMessage('');
    start(async () => {
      try {
        const result = await manageSocialConnection(id, operation);
        if (result.error) { setActionError(result.error); router.refresh(); }
        else { setActionMessage(result.message ?? '연결 상태를 확인했어요.'); router.refresh(); }
      } catch { setActionError('연결 작업을 완료하지 못했어요. 다시 시도해주세요.'); }
      finally { setBusy(null); }
    });
  }

  /**
   * 연결 결과 안내. 주소창 문구는 **고객이 읽는 말**로만 옮긴다 —
   * `not_ready` 를 "App ID 가 없습니다"로 풀면 고객이 할 수 있는 게 없는 정보가 된다.
   */
  const [query, setQuery] = useState('');
  useEffect(() => { setQuery(window.location.search); }, [rows]);
  const notice = useMemo(() => {
    const q = new URLSearchParams(query);
    const connected = q.get('connected');
    if (connected) {
      const row = rows.find((r) => r.id === connected);
      if (!row?.connected || row.readiness !== 'oauth') return { tone: 'info' as const, msg: '계정 연결 상태를 다시 확인해주세요.' };
      const name = row.name;
      return { tone: 'ok' as const, msg: `${name} 계정이 연결됐어요. 게시할 내용은 확인 후 직접 올려 주세요.` };
    }
    if (q.get('canceled')) return { tone: 'info' as const, msg: '연결을 취소하셨어요. 언제든 다시 하실 수 있어요.' };
    const err = q.get('error');
    if (err === 'not_ready') return { tone: 'info' as const, msg: '아직 준비 중인 채널이에요. 열리면 알려드릴게요.' };
    if (err) return { tone: 'info' as const, msg: '연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.' };
    return null;
  }, [rows, query]);

  return (
    <div className="min-h-screen">
      <AppHeader storeName={storeName} current="/channels" />

      <main className="mx-auto max-w-3xl px-5 py-8 sm:px-6">
        {/* 연결하고 돌아왔는데 화면이 그대로면 됐는지 안 됐는지 모른다.
            실패해도 우리 사정(App ID·심사·에러 원문)은 말하지 않는다 — 원인은 서버에 남는다. */}
        {notice && !actionError && !actionMessage && (
          <div
            className={`mb-5 flex items-center gap-2.5 rounded-[var(--radius)] border px-4 py-3 ${
              notice.tone === 'ok'
                ? 'border-[var(--color-good)]/40 bg-[var(--color-good)]/[0.07]'
                : 'border-[var(--color-hair)] bg-[var(--color-panel)]'
            }`}
          >
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ background: notice.tone === 'ok' ? 'var(--color-good)' : 'var(--color-fg-3)' }}
            />
            <span className="text-[13px] text-[var(--color-fg-2)]">{notice.msg}</span>
          </div>
        )}

        <div className="eyebrow">채널</div>
        <h1 className="h1 mt-2">어디에 올릴지 정해요</h1>
        <p className="mt-2 text-[14px] leading-relaxed text-[var(--color-fg-2)]">
          {bizLabel} 추천 채널을 표시했어요. 현재 <b className="text-[var(--color-fg)]">{readyCount}곳</b>의 초안을 준비해요.
          {oauthCount > 0 && <> 저장된 정보 기준으로 계정 연결을 지원하는 {oauthCount}곳 중 {grouped.oauth.filter(r => r.connected).length}곳이 연결됐어요.</>}
          {' '}게시 전 내용을 확인하고 각 채널에 직접 올려주세요.
        </p>

        {saving && <p role="status" className="mt-4 text-[13px] text-[var(--color-fg-2)]">채널 선택을 저장하고 있어요. 완료될 때까지 잠시 기다려주세요.</p>}
        {actionError && <p role="alert" className="mt-4 text-[13px] text-[var(--color-bad)]">{actionError}</p>}
        {actionMessage && <p role="status" className="mt-4 text-[13px] text-[var(--color-fg-2)]">{actionMessage}</p>}
        {/* 확장 — 6곳을 한 번에 여는 유일한 동작이라 가장 앞에 세운다.
            이미 깔았으면 조용히 확인만(설치를 다시 권하면 잔소리가 된다) */}
        {extInstalled === false && (
          <div className="mt-6 rounded-[var(--radius-lg)] border border-[var(--color-amber)]/40 bg-[var(--color-amber)]/[0.06] p-5">
            <div className="flex items-center gap-2">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-amber)]" />
              <span className="text-[14px] font-medium text-[var(--color-fg)]">
                PC 크롬 확장으로 초안 채우기 · 선택
              </span>
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--color-fg-2)]">
              휴대폰에서는 초안을 복사해 직접 붙여넣으세요. 확장은 설치하지 않아도 됩니다.
              PC 크롬에서는 확장으로 제목과 본문을 채울 수 있어요. 게시 전 내용은 직접 확인해주세요.
            </p>
            <a
              href="/extension-guide"
              className="mt-4 inline-block text-[13px] text-[var(--color-fg-2)] underline underline-offset-4"
            >
              설치 방법 보기
            </a>
          </div>
        )}
        {extInstalled === true && (
          <div className="mt-6 flex items-center gap-2.5 rounded-[var(--radius)] border border-[var(--color-hair)] bg-[var(--color-panel)] px-4 py-3">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-good)]" />
            <span className="text-[13px] text-[var(--color-fg-2)]">
              확장이 켜져 있어요. 글마다 <b className="text-[var(--color-fg)]">바로 채우기</b> 버튼이 뜹니다.
            </span>
          </div>
        )}

        {READINESS_ORDER.map((k) => {
          const items = grouped[k];
          if (!items.length) return null;
          const meta = READINESS_LABEL[k];
          return (
            <section key={k} className="mt-8">
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="text-[15px] font-medium tracking-tight">{meta.title}</h2>
                <span className="mono text-[11px] text-[var(--color-fg-4)]">{items.length}</span>
              </div>
              <p className="mt-1 text-[12.5px] text-[var(--color-fg-3)]">{meta.desc}</p>

              <div className="mt-3 divide-y divide-[var(--color-hair)] overflow-hidden rounded-[var(--radius)] border border-[var(--color-hair)]">
                {items.map((r) => (
                  <ChannelLine
                    key={r.id}
                    row={r}
                    busy={busy !== null || saving}
                    recommended={recommended.includes(r.id)}
                    onToggle={onToggle}
                    onOpenKey={() => setOpenKey(r.id)}
                    onManage={onManage}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </main>

      {openKey && (
        <KeySheet
          channelId={openKey}
          onClose={() => setOpenKey(null)}
          onSaved={(verified) => {
            setList((prev) => prev.map((r) => (r.id === openKey ? { ...r, hasKey: true, connected: verified } : r)));
            setActionMessage(verified ? '연결을 확인하고 저장했어요.' : '정보를 저장했어요. 연결 확인은 아직 끝나지 않았어요.');
            setActionError('');
            setOpenKey(null);
          }}
        />
      )}
    </div>
  );
}

/** 한 줄 = 채널 하나. 왼쪽은 정체성, 오른쪽은 **지금 할 수 있는 것** */
function ChannelLine({
  row, busy, recommended, onToggle, onOpenKey, onManage,
}: {
  row: ChannelRow;
  busy: boolean;
  recommended: boolean;
  onToggle: (id: ChannelId, next: boolean) => void;
  onOpenKey: () => void;
  onManage: (id: ChannelId, operation: 'verify' | 'refresh' | 'disconnect') => void;
}) {
  return (
    <div className="flex items-center gap-3 bg-[var(--color-panel)] px-4 py-3.5">
      <span className="h-6 w-[3px] shrink-0 rounded-full" style={{ background: row.color }} />

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[14px] font-medium text-[var(--color-fg)]">{row.name}</span>
          {recommended && (
            <span className="mono shrink-0 rounded-[4px] bg-[var(--color-amber)]/15 px-1.5 py-0.5 text-[10px] text-[var(--color-amber)]">
              추천
            </span>
          )}
        </div>

        {/* 실적 — "연결됨"이라고 적고 0건이면 그게 바로 보이게 같은 줄에 둔다 */}
        <div className="mt-0.5 text-[12px] text-[var(--color-fg-3)]">
          {row.readiness === 'waiting' ? (
            WAITING_REASON[row.id] ?? '아직 준비 중이에요'
          ) : row.readiness === 'oauth' ? (
            row.connected
              ? <span className="text-[var(--color-good)]">계정 연결됨 · 게시는 직접 확인해주세요</span>
              : row.hasKey ? (row.canRenew ? '갱신 또는 다시 연결이 필요해요.' : '다시 연결이 필요해요.') : OAUTH_CHANNELS.find((o) => o.id === row.id)?.unlocks
          ) : row.readiness === 'needsKey' ? (
            row.hasKey ? (row.connected ? '연결 확인됨' : '정보 저장됨 · 연결 확인 대기') : KEY_CHANNELS.find((k) => k.id === row.id)?.unlocks
          ) : row.writesContent ? (
            <span className="mono">
              {row.made === null ? '실적 조회 실패' : `만든 글 ${row.made} · 게시 기록 ${row.posted}`}
            </span>
          ) : (
            '여기엔 글을 만들지 않아요'
          )}
        </div>
      </div>

      <div className="max-w-[55%] shrink-0">
        {row.readiness === 'oauth' || (row.readiness === 'ready' && row.hasKey && OAUTH_CHANNELS.some(c => c.id === row.id)) ? (
          <div className="flex flex-wrap justify-end gap-2">
          {row.readiness === 'oauth' && <a
            href={`/api/connect/${row.id}`}
            className="btn-primary rounded-full px-4 py-1.5 text-[12.5px] font-medium"
          >
            {row.hasKey ? '다시 연결' : '연결하기'}
          </a>}
          {row.readiness === 'oauth' && row.id === 'google_business' && row.canRenew && row.hasKey &&
            <button type="button" disabled={busy} onClick={() => onManage(row.id, 'refresh')} className="rounded-full border px-3 py-1 text-[12px] disabled:opacity-50">연결 갱신</button>}
          {row.connected && (row.id === 'facebook' || row.id === 'threads') && <>
            <button type="button" disabled={busy} onClick={() => onManage(row.id, 'verify')} className="rounded-full border px-3 py-1 text-[12px] disabled:opacity-50">연결 확인</button>
            {row.id === 'threads' && <button type="button" disabled={busy} onClick={() => onManage(row.id, 'refresh')} className="rounded-full border px-3 py-1 text-[12px] disabled:opacity-50">연결 갱신</button>}
          </>}
          {row.hasKey ? <button type="button" disabled={busy} onClick={() => onManage(row.id, 'disconnect')} className="rounded-full border px-3 py-1 text-[12px] disabled:opacity-50">연결 해제</button>
            : <button type="button" disabled={busy} role="switch" aria-checked={row.selected} aria-label={`${row.name} 초안`}
                onClick={() => onToggle(row.id, !row.selected)} className="rounded-full border px-3 py-1 text-[12px] disabled:opacity-50">
                {row.selected ? '초안 끄기' : '초안 켜기'}
              </button>}
          </div>
        ) : row.readiness === 'needsKey' ? (
          <button
            type="button"
            onClick={onOpenKey}
            className="rounded-full border border-[var(--color-hair-strong)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--color-fg-2)] transition hover:border-[var(--color-amber)] hover:text-[var(--color-fg)]"
          >
            {row.hasKey ? '키 바꾸기' : '키 넣기'}
          </button>
        ) : row.readiness === 'waiting' ? (
          <span className="mono text-[11px] text-[var(--color-fg-4)]">대기</span>
        ) : row.id === 'naver_blog' ? (
          <span className="text-[12px] text-[var(--color-fg-3)]">기본 초안</span>
        ) : (
          <button
            type="button"
            role="switch"
            aria-checked={row.selected}
            aria-label={`${row.name} ${row.selected ? '끄기' : '켜기'}`}
            disabled={busy}
            onClick={() => onToggle(row.id, !row.selected)}
            className={`h-6 w-11 rounded-full border transition disabled:opacity-50 ${
              row.selected
                ? 'border-[var(--color-good)] bg-[var(--color-good)]/25'
                : 'border-[var(--color-hair-strong)] bg-transparent'
            }`}
          >
            <span
              className={`block h-4 w-4 rounded-full transition ${
                row.selected ? 'translate-x-[22px] bg-[var(--color-good)]' : 'translate-x-[3px] bg-[var(--color-fg-4)]'
              }`}
            />
          </button>
        )}
      </div>
    </div>
  );
}

/** 키 입력 — 발급처로 바로 보내고, 붙여넣기만 하면 끝나게 */
function KeySheet({
  channelId, onClose, onSaved,
}: {
  channelId: ChannelId;
  onClose: () => void;
  onSaved: (verified: boolean) => void;
}) {
  const spec = KEY_CHANNELS.find((k) => k.id === channelId);
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  if (!spec) return null;
  const filled = spec.fields.every((f) => (values[f.key] ?? '').trim().length > 0);

  async function save() {
    setSaving(true);
    setErr('');
    const res = await saveChannelKey(channelId, values).catch(() => ({ ok: false, verified: false, error: '저장 결과를 확인하지 못했어요.' }));
    setSaving(false);
    if (!res.ok) {
      setErr(res.error ?? '저장하지 못했어요');
      return;
    }
    onSaved(res.verified === true);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-t-[var(--radius-lg)] border border-[var(--color-hair)] bg-[var(--color-panel)] p-5 sm:rounded-[var(--radius-lg)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="eyebrow">{spec.issuer}</div>
        <h2 className="h2 mt-1.5">{spec.unlocks}</h2>
        <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--color-fg-2)]">{spec.issuer}에서 발급받아 아래에 붙여넣으시면 됩니다.</p>

        <a
          href={spec.issueUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-4 flex items-center justify-between rounded-[var(--radius)] border border-[var(--color-hair)] bg-[var(--color-panel-2)] px-4 py-3 transition hover:border-[var(--color-hair-strong)]"
        >
          <span className="text-[13px] text-[var(--color-fg-2)]">
            {spec.issuer}에서 발급받기
          </span>
          <span className="text-[12px] font-medium text-[var(--color-amber)]">열기 ↗</span>
        </a>

        <div className="mt-4 space-y-3">
          {spec.fields.map((f) => (
            <label key={f.key} className="block">
              <span className="eyebrow">{f.label}</span>
              <input
                type="password"
                autoComplete="off"
                value={values[f.key] ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                placeholder="발급받은 값을 붙여넣으세요"
                className="mt-1.5 w-full rounded-[var(--radius-sm)] border border-[var(--color-hair)] bg-[var(--color-bg)] px-3.5 py-2.5 text-[14px] outline-none focus:border-[var(--color-amber)]"
              />
            </label>
          ))}
        </div>

        <p className="mt-3 text-[12px] leading-relaxed text-[var(--color-fg-3)]">
          {canVerifyKey(channelId) ? '발급받은 키로 매출과 주문을 확인해요. 발급처에서 언제든 해제할 수 있어요.'
            : '채널 정보만 저장해요. 발신 프로필과 템플릿 승인을 별도로 확인해야 해요.'}
        </p>

        {err && <p className="mt-3 text-[13px] text-[var(--color-bad)]">{err}</p>}

        <div className="mt-5 flex gap-2.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[var(--color-hair-strong)] px-5 py-2.5 text-[14px] text-[var(--color-fg-2)]"
          >
            나중에
          </button>
          <button
            type="button"
            onClick={save}
            disabled={!filled || saving}
            className="btn-primary flex-1 rounded-full py-2.5 text-[14px] font-medium disabled:opacity-40"
          >
            {/* 실제로 눌러 보는 채널만 "확인" 이라고 쓴다 — 안 하면서 쓰면 그게 거짓말이다 */}
            {saving ? (canVerifyKey(channelId) ? '확인하는 중…' : '저장하는 중…') : '저장하기'}
          </button>
        </div>
      </div>
    </div>
  );
}
