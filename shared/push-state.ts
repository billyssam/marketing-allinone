import type { PushSubscriptionRecord } from './push-subscription';

export function devicePushEnabled(endpoint: string | undefined, savedEndpoints: string[], permitted: boolean): boolean {
  return permitted && Boolean(endpoint && savedEndpoints.includes(endpoint));
}

/** 실패한 SW 등록/네트워크가 설정 화면을 무한 대기로 만들지 않게 한다. */
export async function bounded<T>(promise: Promise<T>, ms = 8000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('연결이 지연되고 있어요. 잠시 후 다시 시도해주세요.')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export type BrowserPushDevice = PushSubscriptionRecord & { applicationKey: string };
export type PushStatus = { ok: false } | { ok: true; ownerId: string; saved: boolean; currentKey: boolean };
export type PendingPushSave = { ownerId: string; device: BrowserPushDevice };

export function sameDevice(a: BrowserPushDevice, b: BrowserPushDevice) {
  return a.endpoint === b.endpoint && a.keys.auth === b.keys.auth &&
    a.keys.p256dh === b.keys.p256dh && a.applicationKey === b.applicationKey;
}

/** Only the device created in this component may resume an interrupted save. */
export function pushDeviceAction(
  ownerId: string, status: PushStatus, device: BrowserPushDevice | null, pending: PendingPushSave | null,
) {
  if (!ownerId || !status.ok || ownerId !== status.ownerId) return 'changed';
  if (!device) return 'subscribe';
  if (status.saved) return status.currentKey ? 'use' : 'rotate';
  if (status.currentKey && pending?.ownerId === ownerId && sameDevice(device, pending.device)) return 'retry-save';
  return 'unverified';
}

/** Browser removal must follow a confirmed server removal for the same account. */
export function pushRemovalAction(
  ownerId: string, status: PushStatus, expected: BrowserPushDevice, current: BrowserPushDevice | null,
) {
  if (!ownerId || !status.ok || status.ownerId !== ownerId || status.saved) return 'changed';
  if (!current) return 'done';
  return sameDevice(expected, current) ? 'unsubscribe' : 'changed';
}

/** A repeated endpoint with changed keys is a conflict on both save and remove. */
export function pushEndpointState(saved: PushSubscriptionRecord[], device: PushSubscriptionRecord) {
  const matches = saved.filter(s => s.endpoint === device.endpoint);
  if (!matches.length) return 'missing';
  const { keys } = matches[0];
  return matches.length === 1 && keys.auth === device.keys.auth && keys.p256dh === device.keys.p256dh
    ? 'saved' : 'conflict';
}

export async function requestPushPermission(request: () => Promise<NotificationPermission>, timeout = 30_000) {
  try {
    return await bounded(request(), timeout);
  } catch {
    return 'unanswered' as const;
  }
}
