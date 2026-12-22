import { safeAuthRedirect } from './auth-redirect';

type Identity = { id: string };
type SessionResult = {
  data: { session: { user: Identity } | null; user: Identity | null; redirectType?: string | null };
  error: unknown;
};

/** SDK에서 오류가 없어도 세션을 얻지 못하는 경우가 있다. */
export function hasAuthSession({ data, error }: SessionResult): boolean {
  return !error && !!data.user?.id && data.session?.user?.id === data.user.id;
}

const errorKeys = ['error', 'error_code', 'error_description'];

/** 공급자의 원문·코드·토큰은 주소나 화면에 다시 넣지 않는다. */
function linkError(params: URLSearchParams) {
  if (!errorKeys.some((key) => params.has(key))) return null;
  return errorKeys.some((key) => /expired|invalid/i.test(params.get(key) ?? '')) ? 'expired' : 'failed';
}

/** 코드를 교환하는 PKCE와 브라우저에서만 읽을 수 있는 해시를 구분한다. */
export async function authCallbackPath(
  params: URLSearchParams,
  exchange: (code: string) => Promise<SessionResult>,
): Promise<string> {
  const next = safeAuthRedirect(params.get('next'));
  const finish = '/auth/finish?next=' + encodeURIComponent(next);
  const failure = linkError(params);
  if (failure) return finish + '&failure=' + failure;
  if (!params.has('code')) return params.has('next') ? finish : '/auth/finish';
  const code = params.get('code');
  if (code && params.getAll('code').length === 1) {
    try {
      const result = await exchange(code);
      if (hasAuthSession(result)) {
        return !params.has('next') && result.data.redirectType === 'recovery' ? '/reset-password' : next;
      }
    } catch { /* 네트워크 또는 쿠키 오류도 같은 복구 안내로 보낸다. */ }
  }
  return finish + '&failure=code';
}

export async function finishAuthLink(
  params: URLSearchParams,
  hash: URLSearchParams,
  setSession: (tokens: { access_token: string; refresh_token: string }) => Promise<SessionResult>,
) {
  const next = safeAuthRedirect(params.get('next'), hash.get('type') === 'recovery' ? '/reset-password' : '/dashboard');
  const failure = params.get('failure') || linkError(params) || linkError(hash);
  if (failure === 'expired') return { error: '링크가 만료됐거나 이미 사용됐어요. 다시 요청해주세요.' };
  if (failure === 'code') return { error: '인증을 완료하지 못했어요. 요청한 브라우저에서 가장 최근 링크를 열거나 다시 요청해주세요.' };
  const failed = '로그인 링크를 처리하지 못했어요. 다시 시도해주세요.';
  if (failure) return { error: failed };
  const access_token = hash.get('access_token');
  const refresh_token = hash.get('refresh_token');
  if (!access_token || !refresh_token) return { error: '로그인 정보를 찾지 못했어요. 메일의 링크를 다시 열어주세요.' };
  if (hash.getAll('access_token').length !== 1 || hash.getAll('refresh_token').length !== 1) return { error: failed };
  try {
    if (hasAuthSession(await setSession({ access_token, refresh_token }))) return { next };
  } catch { /* 원문에 인증 정보가 있을 수 있다. */ }
  return { error: failed };
}

/** 다른 탭에서 계정을 바꾸거나 세션이 만료되면 열린 폼으로 비밀번호를 저장하지 않는다. */
export async function saveAccountPassword(
  auth: {
    getUser(): Promise<{ data: { user: Identity | null }; error: unknown }>;
    updateUser(input: { password: string }): Promise<{ data: { user: Identity | null }; error: { code?: string } | null }>;
  },
  expectedUserId: string,
  password: string,
  confirm: string,
): Promise<string | null> {
  if (password.length < 6) return '비밀번호는 6자 이상이어야 합니다';
  if (password !== confirm) return '두 비밀번호가 서로 달라요';
  const unknown = '비밀번호 변경을 확인하지 못했어요. 로그인 화면에서 확인 후 필요한 경우 다시 요청해주세요.';
  try {
    const current = await auth.getUser();
    if (!expectedUserId || current.error || current.data.user?.id !== expectedUserId) {
      return '로그인 계정이 바뀌었거나 링크가 만료됐어요. 재설정 메일을 다시 요청해주세요.';
    }
    const { error, data } = await auth.updateUser({ password });
    if (error?.code === 'same_password') return '이전 비밀번호와 다른 비밀번호를 입력해주세요.';
    if (error?.code === 'weak_password') return '더 긴 비밀번호에 문자와 숫자, 특수문자를 섞어주세요.';
    if (error || data.user?.id !== expectedUserId) return unknown;
    return null;
  } catch {
    return unknown;
  }
}
