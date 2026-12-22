import { FACEBOOK_GRAPH_BASE, INSTAGRAM_SCOPES } from './oauth-config';

/** Verify channel identity with read-only provider calls before recording a connection. */
export async function verifyOAuthIdentity(channel: string, token: string, fetcher: typeof fetch = fetch): Promise<{ externalId: string }> {
  async function read(url: string): Promise<any> {
    try {
      const response = await fetcher(url, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
        redirect: 'error', cache: 'no-store',
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!data || typeof data !== 'object' || data.error) throw new Error();
      return data;
    } catch { throw new Error('계정 응답을 확인하지 못했습니다'); }
  }
  if (channel === 'instagram') {
    const permissions = await read(`${FACEBOOK_GRAPH_BASE}/me/permissions`);
    const granted = new Set((Array.isArray(permissions.data) ? permissions.data : [])
      .filter((p: any) => p?.status === 'granted').map((p: any) => p.permission));
    for (const permission of INSTAGRAM_SCOPES) {
      if (!granted.has(permission)) throw new Error('필수 계정 권한이 승인되지 않았습니다');
    }
    const pages = await read(`${FACEBOOK_GRAPH_BASE}/me/accounts?fields=id,instagram_business_account,tasks&limit=100`);
    // Do not discard accounts with missing permissions before checking for
    // ambiguity. Otherwise a second, unintended business could be selected.
    const linked = Array.isArray(pages.data)
      ? pages.data.filter((page: any) => page?.instagram_business_account != null) : [];
    if (pages.paging?.next || linked.length !== 1) throw new Error('연결할 인스타 계정을 하나로 확인하지 못했습니다');
    const { instagram_business_account: account, tasks } = linked[0];
    if (typeof account.id !== 'string' || !/^\d+$/.test(account.id)) throw new Error('인스타 계정 식별자가 올바르지 않습니다');
    if (!Array.isArray(tasks) || !tasks.some((task) => task === 'MANAGE' || task === 'CREATE_CONTENT')) {
      throw new Error('연결된 페이지의 콘텐츠 작성 권한을 확인하지 못했습니다');
    }
    return { externalId: account.id };
  }
  if (channel === 'google_business') {
    const accounts = await read('https://mybusinessaccountmanagement.googleapis.com/v1/accounts');
    if (accounts.nextPageToken || !Array.isArray(accounts.accounts) || !accounts.accounts.length) throw new Error('관리할 구글 계정을 확인하지 못했습니다');
    const ids = new Set<string>();
    for (const account of accounts.accounts) {
      if (typeof account.name !== 'string' || !/^accounts\/\d+$/.test(account.name)) throw new Error('계정 식별자가 올바르지 않습니다');
      const locations = await read(`https://mybusinessbusinessinformation.googleapis.com/v1/${account.name}/locations?readMask=name&pageSize=100`);
      if (locations.nextPageToken) throw new Error('여러 매장은 선택 절차가 필요합니다');
      for (const location of locations.locations ?? []) {
        if (typeof location.name !== 'string' || !/^locations\/\d+$/.test(location.name)) throw new Error('매장 식별자가 올바르지 않습니다');
        ids.add(location.name);
      }
    }
    if (ids.size !== 1) throw new Error('연결할 구글 매장을 하나로 확인하지 못했습니다');
    return { externalId: [...ids][0] };
  }
  throw new Error('지원하지 않는 계정 연결입니다');
}
