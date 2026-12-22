import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authConfigurationProblems, matchesRecoveryCallback } from '../../shared/auth-health';
import { safeAuthRedirect } from '../../shared/auth-redirect';
import { authCallbackPath, finishAuthLink, hasAuthSession, saveAccountPassword } from '../../shared/auth-link';

const user = { id: 'fixture-A' };
const other = { id: 'fixture-B' };
const authenticated = { data: { user, session: { user } }, error: null };
const empty = { data: { user: null, session: null }, error: null };
const tokens = new URLSearchParams({ access_token: 'mock-access', refresh_token: 'mock-refresh' });
const reset = new URLSearchParams({ next: '/reset-password' });
const pkce = new URLSearchParams({ code: 'mock-code', next: '/reset-password' });

test('세션과 사용자 양쪽의 계정 확인이 필요하다', () => {
  assert.equal(hasAuthSession(authenticated), true);
  assert.equal(hasAuthSession(empty), false);
  assert.equal(hasAuthSession({ ...authenticated, error: new Error() }), false);
  assert.equal(hasAuthSession({ data: { user, session: { user: other } }, error: null }), false);
});

test('로그인 복귀 주소는 정규화한 뒤에도 같은 사이트의 경로여야 한다', () => {
  assert.equal(safeAuthRedirect('/prepare?post=42'), '/prepare?post=42');
  assert.equal(safeAuthRedirect('/a/..//example.invalid'), '/dashboard');
});

test('복구와 가입 PKCE는 유효한 세션을 받은 경우에만 해당 화면으로 이동한다', async () => {
  for (const next of ['/reset-password', '/onboarding', '/prepare?post=42']) {
    const query = new URLSearchParams({ next, code: 'mock' });
    assert.equal(await authCallbackPath(query, async () => authenticated), next);
  }
  for (const result of [async () => empty, async () => { throw new Error('internal-only'); }]) {
    const path = await authCallbackPath(pkce, result);
    assert.match(path, /^\/auth\/finish\?.*failure=code$/);
    assert.doesNotMatch(path, /internal-only|mock-code/);
    const view = await finishAuthLink(new URL(path, 'https://example.invalid').searchParams, tokens, async () => authenticated);
    assert.match(view.error ?? '', /요청한 브라우저/);
    assert.equal(view.next, undefined);
  }
});

test('공급자 오류를 전달할 때 코드 교환을 건너뛰고 원문을 제거한다', async () => {
  const query = new URLSearchParams({ error_code: 'otp_expired', error_description: 'internal-only', code: 'mock' });
  let attempts = 0;
  const path = await authCallbackPath(query, async () => { attempts++; return authenticated; });
  assert.equal(attempts, 0);
  assert.equal(path, '/auth/finish?next=%2Fdashboard&failure=expired');
});

test('코드가 없는 초대·복구 링크는 해시 처리를 거친 후에만 이동한다', async () => {
  const path = await authCallbackPath(reset, async () => authenticated);
  assert.equal(path, '/auth/finish?next=%2Freset-password');
  const result = await finishAuthLink(reset, tokens, async () => authenticated);
  assert.deepEqual(result, { next: '/reset-password' });
  const noNext = await authCallbackPath(new URLSearchParams(), async () => authenticated);
  const fallback = await finishAuthLink(new URL(noNext, 'https://example.invalid').searchParams, new URLSearchParams(tokens.toString() + '&type=recovery'), async () => authenticated);
  assert.deepEqual(fallback, { next: '/reset-password' });
  assert.equal(await authCallbackPath(new URLSearchParams({ code: 'mock' }), async () => ({
    data: { ...authenticated.data, redirectType: 'recovery' }, error: null,
  })), '/reset-password');
});

test('해시가 만료·불완전하면 세션을 설정하지 않는다', async () => {
  for (const hash of [new URLSearchParams('error=invalid'), new URLSearchParams('access_token=mock'),
    new URLSearchParams(tokens.toString() + '&refresh_token=extra'), new URLSearchParams()]) {
    let attempts = 0;
    const result = await finishAuthLink(reset, hash, async () => { attempts++; return authenticated; });
    assert.equal(attempts, 0);
    assert.ok(result.error);
  }
});

test('오류가 없어도 세션이 비어 있으면 해시 복귀를 성공으로 표시하지 않는다', async () => {
  for (const setSession of [async () => empty, async () => { throw new Error('internal-only'); }]) {
    const result = await finishAuthLink(reset, tokens, setSession);
    assert.equal(result.next, undefined);
    assert.ok(result.error);
    assert.doesNotMatch(result.error, /internal-only|mock-/);
  }
});

test('비밀번호 폼을 연 뒤 세션 만료·다른 계정 전환·입력 오류 시 저장 호출 0회', async () => {
  let writes = 0;
  const updateUser = async () => { writes++; return { data: { user }, error: null }; };
  for (const active of [null, other]) {
    const getUser = async () => ({ data: { user: active }, error: null });
    assert.ok(await saveAccountPassword({ getUser, updateUser }, user.id, 'mock-pass', 'mock-pass'));
  }
  const getUser = async () => authenticated;
  assert.ok(await saveAccountPassword({ getUser, updateUser }, user.id, 'short', 'short'));
  assert.ok(await saveAccountPassword({ getUser, updateUser }, user.id, 'mock-pass', 'different'));
  assert.equal(writes, 0);
});

test('비밀번호 변경 응답의 대상과 성공을 모두 확인한다', async () => {
  const getUser = async () => authenticated;
  let writes = 0;
  const updateUser = async () => { writes++; return { data: { user }, error: null }; };
  assert.equal(await saveAccountPassword({ getUser, updateUser }, user.id, 'mock-pass', 'mock-pass'), null);
  assert.equal(writes, 1);
  for (const fail of [
    async () => ({ data: { user: other }, error: null }),
    async () => ({ data: { user: null }, error: { code: 'same_password' } }),
    async () => { throw new Error('internal-only'); },
  ]) {
    const result = await saveAccountPassword({ getUser, updateUser: fail }, user.id, 'mock-pass', 'mock-pass');
    assert.ok(result);
    assert.doesNotMatch(result, /internal-only|mock-pass/);
  }
});

test('복구 링크의 주소·콜백·목적지를 모두 확인하며 같은 도메인의 홈 대체는 실패다', () => {
  const app = 'https://sample.invalid';
  const callback = app + '/auth/callback?next=/reset-password';
  const link = (target: string) => 'https://auth.invalid/verify?redirect_to=' + encodeURIComponent(target);
  assert.ok(matchesRecoveryCallback(link(callback), app));
  assert.ok(matchesRecoveryCallback(link(app + '/auth/callback?next=%2Freset-password'), app));
  for (const target of [app, app + '/auth/callback', app + '/auth/callback?next=/onboarding',
    callback + '&next=/dashboard', callback + '#ignored', callback.replace('sample', 'other'), 'malformed']) {
    assert.equal(matchesRecoveryCallback(link(target), app), false);
  }
  assert.equal(matchesRecoveryCallback('malformed', app), false);
});

test('공개 가입이 실제 닫혀 있거나 이메일 인증이 꺼져 있으면 준비 완료로 보지 않는다', () => {
  const config = { signupMode: 'public', smtpDeclared: true };
  assert.deepEqual(authConfigurationProblems({ disable_signup: false, external: { email: true } }, config), []);
  assert.ok(authConfigurationProblems({ disable_signup: true }, config).length);
  assert.ok(authConfigurationProblems({}, config).length);
  assert.ok(authConfigurationProblems({ disable_signup: false, external: { email: false } }, config).length);
});
