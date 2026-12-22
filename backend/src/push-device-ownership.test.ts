import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  pushDeviceAction, pushEndpointState, pushRemovalAction, requestPushPermission, sameDevice,
  type BrowserPushDevice, type PushStatus,
} from '../../shared/push-state';

const device: BrowserPushDevice = {
  endpoint: 'https://example.test/mock',
  keys: { auth: 'auth-one', p256dh: 'device-one' },
  applicationKey: 'app-one',
};
const changedDevices = [
  { ...device, endpoint: device.endpoint + '-other' },
  { ...device, keys: { ...device.keys, auth: 'auth-two' } },
  { ...device, keys: { ...device.keys, p256dh: 'device-two' } },
  { ...device, applicationKey: 'app-two' },
];
const saved = { ok: true, ownerId: 'qa', saved: true, currentKey: true } as const;
const absent = { ...saved, saved: false };
const pending = { ownerId: 'qa', device };

test('기존 구독의 소유자가 불명확하면 해제, 키 교체, 재저장을 선택하지 않는다', () => {
  assert.equal(pushDeviceAction('qa', absent, null, null), 'subscribe');
  assert.equal(pushDeviceAction('qa', absent, device, null), 'unverified');
  assert.equal(pushDeviceAction('qa', { ...absent, currentKey: false }, device, null), 'unverified');
  assert.equal(pushDeviceAction('qa', { ...absent, currentKey: false }, device, pending), 'unverified');
  assert.equal(pushDeviceAction('qa', absent, device, { ...pending, ownerId: 'other' }), 'unverified');
});

test('본인 구독에만 VAPID 교체를 허용하고 저장 성공이 재확인돼야 켜진다', () => {
  assert.equal(pushDeviceAction('qa', { ...saved, currentKey: false }, device, null), 'rotate');
  assert.equal(pushDeviceAction('qa', saved, device, null), 'use');
  assert.equal(pushDeviceAction('qa', saved, device, pending), 'use');
  assert.equal(pushDeviceAction('qa', absent, device, pending), 'retry-save');
  for (const current of changedDevices) {
    assert.equal(sameDevice(device, current), false);
    assert.equal(pushDeviceAction('qa', absent, current, pending), 'unverified');
  }
});

test('계정 전환과 조회 실패 시 새 구독, 저장 완료, 해제를 모두 보류한다', () => {
  const failures: PushStatus[] = [{ ok: false }, { ...saved, ownerId: 'other' }, { ...absent, ownerId: 'other' }];
  for (const status of failures) {
    assert.equal(pushDeviceAction('qa', status, null, null), 'changed');
    assert.equal(pushDeviceAction('qa', status, device, pending), 'changed');
    assert.equal(pushRemovalAction('qa', status, device, device), 'changed');
    assert.equal(pushRemovalAction('qa', status, device, null), 'changed');
  }
  assert.equal(pushDeviceAction('', absent, null, null), 'changed');
});

test('동일 주소에 다른 기기 키가 있거나 중복된 목록은 추가와 삭제 모두 거부한다', () => {
  assert.equal(pushEndpointState([], device), 'missing');
  assert.equal(pushEndpointState([changedDevices[0]], device), 'missing');
  assert.equal(pushEndpointState([device], device), 'saved');
  assert.equal(pushEndpointState([device, device], device), 'conflict');
  for (const changed of changedDevices.slice(1, 3)) {
    assert.equal(pushEndpointState([changed], device), 'conflict');
    assert.equal(pushEndpointState([device, changed], device), 'conflict');
  }
});

test('서버에서 해제된 뒤 기기가 바뀌면 새 구독을 지우지 않고 동일 기기만 재시도한다', () => {
  assert.equal(pushRemovalAction('qa', saved, device, device), 'changed');
  assert.equal(pushRemovalAction('qa', absent, device, null), 'done');
  assert.equal(pushRemovalAction('qa', absent, device, { ...device }), 'unsubscribe');
  for (const next of changedDevices) assert.equal(pushRemovalAction('qa', absent, device, next), 'changed');
});

test('허용, 명시적 차단, 창 닫힘, 미응답과 예외를 구분하고 자동 재요청하지 않는다', async () => {
  for (const answer of ['granted', 'denied', 'default'] as const) {
    assert.equal(await requestPushPermission(async () => answer), answer);
  }
  let calls = 0;
  let late!: (value: NotificationPermission) => void;
  const request = () => new Promise<NotificationPermission>(resolve => { calls++; late = resolve; });
  const result = await requestPushPermission(request, 5);
  late('granted');
  assert.equal(result, 'unanswered');
  assert.equal(calls, 1);
  assert.equal(await requestPushPermission(async () => { throw new Error('unsupported'); }), 'unanswered');
  assert.equal(await requestPushPermission(() => { throw new Error('blocked'); }), 'unanswered');
});
