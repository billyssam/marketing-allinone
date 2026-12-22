'use client';

import { useEffect, useRef, useState } from 'react';
import { savePushSubscription, removePushSubscription, devicePushStatus, type PushSub } from '@/app/settings/push-actions';
import {
  bounded, pushDeviceAction, pushRemovalAction, requestPushPermission, sameDevice, type PendingPushSave,
} from '@shared/push-state';

/**
 * 아침 알림 켜기 — 카톡봇 자리를 대신하는 모바일 진입점.
 *
 * 왜 필요한가: 매일 아침 글이 준비돼도 **사장님이 앱을 열어야만** 안다.
 * 열지 않으면 그날 글은 그냥 지나간다("올린 날 0/7"의 진짜 원인이 여기일 수 있다).
 * 알림톡은 심사 2주 + 건당 과금이라 지금 못 쓰고, 웹 푸시는 무료·즉시다.
 *
 * 정직하게 알린다: iOS는 **홈 화면에 추가한 뒤에만** 알림을 받을 수 있다(Safari 제약).
 * 안 되는 걸 되는 것처럼 두면 사장님은 알림을 기다리다 서비스를 접는다.
 */
type State = 'loading' | 'unsupported' | 'ios-needs-install' | 'off' | 'on' | 'denied' | 'unknown' | 'cleanup';

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

function browserRecord(sub: PushSubscription): PushSub {
  const keys = sub.toJSON().keys;
  const key = sub.options?.applicationServerKey;
  return {
    endpoint: sub.endpoint,
    keys: { p256dh: keys?.p256dh ?? '', auth: keys?.auth ?? '' },
    applicationKey: key ? btoa(String.fromCharCode(...new Uint8Array(key))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : '',
  };
}

const unverifiedDevice = '이 계정에 등록된 기기인지 확인할 수 없어요. 알림을 처음 켠 계정에서 확인한 뒤 상태를 다시 확인해주세요.';

async function removeDevice(manager: PushManager, expected: PushSub, ownerId: string) {
  const sub = await bounded(manager.getSubscription());
  if (sub && !sameDevice(expected, browserRecord(sub))) throw new Error('구독 변경');
  const removed = await bounded(removePushSubscription(expected, ownerId));
  if (!removed.ok) throw new Error('저장된 구독 해제 실패');
  const status = await bounded(devicePushStatus(expected));
  const current = await bounded(manager.getSubscription());
  const action = pushRemovalAction(ownerId, status, expected, current && browserRecord(current));
  if (action === 'done') return;
  if (!sub || !current || action !== 'unsubscribe') throw new Error('계정 또는 구독 변경');
  if (!await bounded(current.unsubscribe()) || await bounded(manager.getSubscription())) throw new Error('해제 실패');
}

export function PushToggle({ publicKey, emphasize = false }: { publicKey?: string; emphasize?: boolean }) {
  const [state, setState] = useState<State>('loading');
  const [busy, setBusy] = useState(false);
  const [permissionPending, setPermissionPending] = useState(false);
  const [err, setErr] = useState('');

  const [reload, setReload] = useState(0);
  const owner = useRef('');
  const active = useRef<PushSub | null>(null);
  const pending = useRef<PendingPushSave | null>(null);

  useEffect(() => {
    setState('loading');
    setErr('');
    active.current = null;
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as { standalone?: boolean }).standalone === true;
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);

    // ⚠️ iOS 판정이 **차단 판정보다 먼저**여야 한다.
    // 순서를 바꿨더니 아이폰 사장님에게 "브라우저 주소창의 자물쇠를 누르세요"가 떴다 —
    // 아이폰엔 그런 UI가 없다(2026-08-18 사장님 시뮬레이션, iOS UA로 실측).
    // 홈 화면에 추가하기 전엔 무슨 안내를 해도 소용이 없으므로 그것부터 말한다.
    if (isIos && !isStandalone) {
      setState('ios-needs-install');
      return;
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      setState('unsupported');
      return;
    }
    if (Notification.permission === 'denied') {
      setState('denied');
      return;
    }
    let alive = true;
    bounded(navigator.serviceWorker.ready)
      .then((reg) => bounded(reg.pushManager.getSubscription()))
      .then(async (browser) => {
        const sub = browser && browserRecord(browser);
        const status = await bounded(devicePushStatus(sub));
        if (!alive) return;
        if (!status.ok || (owner.current && status.ownerId !== owner.current)) throw new Error('구독 조회 실패');
        owner.current = status.ownerId;
        const action = pushDeviceAction(owner.current, status, sub, pending.current);
        if (action === 'unverified' || action === 'changed') {
          setErr(unverifiedDevice);
          setState('unknown');
          return;
        }
        const enabled = action === 'use' && Notification.permission === 'granted';
        if (enabled) active.current = sub;
        if (action !== 'retry-save') pending.current = null;
        if (action === 'retry-save') setErr('이 기기의 저장이 끝나지 않았어요. 알림 켜기로 다시 저장해주세요.');
        if (action === 'rotate') setErr('알림 연결 키가 바뀌었어요. 다시 켜서 연결해주세요.');
        setState(enabled ? 'on' : 'off');
      })
      .catch(() => { if (alive) { setState('unknown'); setErr('현재 계정의 알림 설정을 확인하지 못했어요. 계정을 확인하고 새로고침해주세요.'); } });
    return () => { alive = false; };
  }, [publicKey, reload]);

  async function enable() {
    if (!publicKey) {
      setErr('알림 연결을 확인하고 있어요. 대시보드에서는 초안을 계속 확인할 수 있어요.');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const ownerId = owner.current;
      let perm: NotificationPermission | 'unanswered' = Notification.permission;
      if (perm === 'default') {
        setPermissionPending(true);
        try {
          perm = await requestPushPermission(() => Notification.requestPermission());
        } finally {
          setPermissionPending(false);
        }
      }
      if (perm !== 'granted' || Notification.permission !== 'granted') {
        if (perm === 'denied' || Notification.permission === 'denied') setState('denied');
        else {
          setErr(perm === 'unanswered'
            ? '이 창에서 허용 응답을 받지 못했어요. 사이트 알림 설정을 확인한 뒤 상태를 다시 확인해주세요.'
            : '알림 허용을 마치지 않았어요. 상태를 다시 확인한 뒤 알림 켜기를 눌러주세요.');
          setState('unknown');
        }
        return;
      }
      const manager = (await bounded(navigator.serviceWorker.ready)).pushManager;
      const existing = await bounded(manager.getSubscription());
      const current = existing && browserRecord(existing);
      const status = await bounded(devicePushStatus(current));
      const action = pushDeviceAction(ownerId, status, current, pending.current);
      if (action === 'changed') throw new Error('계정 변경');
      if (action === 'unverified') {
        setState('unknown');
        setErr(unverifiedDevice);
        return;
      }

      let device = current;
      if (current && action === 'rotate') {
        active.current = current;
        try {
          await removeDevice(manager, current, ownerId);
        } catch {
          setState('cleanup');
          setErr('이전 기기 연결을 해제하지 못했어요. 해제를 마친 뒤 다시 켜주세요.');
          return;
        }
        active.current = null;
        device = null;
      }
      if (!device) {
        // A different tab may have registered a device while the account was being checked.
        if (await bounded(manager.getSubscription())) throw new Error('구독 변경');
        device = browserRecord(await bounded(manager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
        })));
        if (current && sameDevice(device, current)) throw new Error('이전 구독 재사용');
        pending.current = { ownerId, device };
      }
      if (action !== 'use') {
        const saved = await bounded(savePushSubscription(device, ownerId));
        if (!saved.ok) {
          setState('unknown');
          setErr(saved.error ?? '저장하지 못했어요.');
          return;
        }
      }
      const confirmed = await bounded(devicePushStatus(device));
      const browser = await bounded(manager.getSubscription());
      if (!browser || !sameDevice(device, browserRecord(browser)) || Notification.permission !== 'granted' ||
        pushDeviceAction(ownerId, confirmed, device, null) !== 'use') {
        throw new Error('기기 구독 변경');
      }
      pending.current = null;
      active.current = device;
      setState('on');
    } catch {
      setState('unknown');
      setErr('알림 설정을 완료하지 못했어요. 저장 상태를 다시 확인해주세요.');
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    setErr('');
    try {
      const device = active.current;
      if (!device) throw new Error('구독 상태 미확인');
      const manager = (await bounded(navigator.serviceWorker.ready)).pushManager;
      await removeDevice(manager, device, owner.current);
      active.current = null;
      setState('off');
    } catch {
      setState('cleanup');
      setErr('알림 해제를 완료하지 못했어요. 다시 시도해주세요.');
    } finally {
      setBusy(false);
    }
  }

  if (state === 'loading') return <p role="status" className="mt-3 text-[13px] text-[var(--color-fg-3)]">이 기기의 알림 상태를 확인하는 중…</p>;
  if (state === 'unsupported') return <p className="mt-3 text-[13px] text-[var(--color-fg-3)]">이 브라우저에서는 알림을 지원하지 않아요. 대시보드에서 초안을 확인해주세요.</p>;

  /**
   * 아직 한 대도 구독이 없으면 **눈에 띄게** 만든다.
   *
   * 매일 아침 글이 준비돼도 여기가 꺼져 있으면 사장님은 그걸 영영 모른다 —
   * 실사용자 한 분이 9일치 글을 한 번도 못 받았다(2026-08-26~09-08 실측).
   * ⚠️ 이 강조를 대시보드에 **별도 상자로** 넣었더니 같은 얘기가 두 번 나왔다.
   *    알림 상태를 아는 곳은 여기 하나뿐이므로 강조도 여기서 한다.
   */
  const box = emphasize
    ? 'mt-3 flex items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-[var(--color-amber)]/40 bg-[var(--color-amber)]/[0.06] px-4 py-3.5'
    : 'panel mt-3 flex items-center justify-between gap-3 rounded-[var(--radius-lg)] px-4 py-3';
  const label = 'text-[13px] text-[var(--color-fg-2)]';

  if (state === 'ios-needs-install') {
    return (
      <div className={box}>
        <span className={label}>
          <b className="text-[var(--color-fg)]">아침 알림</b>을 받으려면 먼저 홈 화면에 추가해 주세요
          <span className="block text-[12px] text-[var(--color-fg-3)]">공유 → 홈 화면에 추가 (아이폰은 이 방법만 됩니다)</span>
        </span>
      </div>
    );
  }
  if (state === 'denied') {
    return (
      <div className={box}>
        <span className={label}>
          알림이 차단돼 있어요
          <span className="block text-[12px] text-[var(--color-fg-3)]">브라우저의 이 사이트 설정에서 알림을 허용해주세요. 아이폰은 기기 설정 → 알림에서 홈 화면 앱을 확인해주세요.</span>
        </span>
        <button type="button" className="btn-primary shrink-0" onClick={() => setReload((n) => n + 1)}>상태 다시 확인</button>
      </div>
    );
  }

  return (
    <div className={box}>
      <span className={label}>
        <b className="text-[var(--color-fg)]">아침 알림</b>
        <span className="block text-[12px] text-[var(--color-fg-3)]">
          {state === 'on' ? '이 기기의 알림 설정이 저장됐어요' : state === 'unknown' || state === 'cleanup' ? '' : '초안 준비 알림을 이 기기로 받아보세요. 알림 없이도 대시보드에서 확인할 수 있어요.'}
        </span>
        {permissionPending && <span role="status" className="block text-[12px]">허용 창이 보이지 않으면 사이트 알림 설정을 확인해주세요. 30초 뒤에 상태를 다시 확인할 수 있어요.</span>}
        {err && <span role="alert" className="block text-[12px] text-[var(--color-bad)]">{err}</span>}
      </span>
      <button
        type="button"
        onClick={state === 'unknown' ? () => setReload((n) => n + 1) : state === 'on' || state === 'cleanup' ? disable : enable}
        disabled={busy}
        className={
          state === 'on'
            ? 'shrink-0 rounded-full border border-[var(--color-hair-strong)] px-4 py-1.5 text-[12.5px] text-[var(--color-fg-2)] disabled:opacity-40'
            : 'btn-primary shrink-0 rounded-full px-4 py-1.5 text-[12.5px] font-medium disabled:opacity-40'
        }
      >
        {busy ? (permissionPending ? '허용 대기…' : '저장 중…')
          : state === 'unknown' ? '상태 다시 확인' : state === 'cleanup' ? '해제 다시 시도' : state === 'on' ? '알림 끄기' : '알림 켜기'}
      </button>
    </div>
  );
}
