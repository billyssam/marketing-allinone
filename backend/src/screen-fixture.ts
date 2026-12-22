import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Page } from 'playwright';

const labels = {
  channels: ['채널검증 매장'],
  dashboard: ['대시보드검증 매장'],
  regulars: ['단골검증 매장'],
  extension: ['확장검증 매장'],
  reply: ['답글검증 A', '답글검증 B'],
} as const;
type Suite = keyof typeof labels;

export interface ScreenOwner {
  id: string;
  storeId: string;
  store: string;
  email: string;
  password: string;
  marker: string;
}

// Stable across a GitHub job and its always() cleanup. No secret, customer
// addresses or bearer tokens go into this key. Local runs use separate UUIDs.
export function screenRun(args = process.argv, env: NodeJS.ProcessEnv = process.env): string {
  if (env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT) {
    return `ci:${env.GITHUB_REPOSITORY}:${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT}:${env.GITHUB_JOB}`;
  }
  const id = args.find(a => a.startsWith('--run='))?.slice(6);
  if (id && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return id;
  if (id !== undefined || args.includes('--cleanup-only')) throw new Error('정리 대상 실행 ID가 필요합니다.');
  return randomUUID();
}

// Deterministic fixture IDs let a fresh CI process clean up an interrupted
// run by exact ID, without listing users or searching by display name.
function fixtureId(key: string) {
  const hex = createHash('sha256').update(key).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function screenOwners(suite: Suite, run: string): ScreenOwner[] {
  return labels[suite].map((name, slot) => {
    const marker = fixtureId(`maio-screen-v1:${suite}:${run}:${slot}`);
    const id = fixtureId(`${marker}:user`);
    return {
      id, marker, storeId: fixtureId(`${marker}:store`), store: `${name} ${marker.slice(0, 8)}`,
      email: `qa-${suite}-${id}@example.com`, password: randomBytes(32).toString('base64url') + 'aA2!',
    };
  });
}

export function screenOrigin(input: string) {
  const url = new URL(input);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
    !(url.origin === 'https://marketing-allinone.vercel.app' || (local && ['http:', 'https:'].includes(url.protocol)))) {
    throw new Error('검증용 앱 주소가 아닙니다.');
  }
  return url.origin;
}

export async function screenLogin(page: Page, base: string, next: string, owner: ScreenOwner) {
  const origin = screenOrigin(base);
  const target = new URL(next, origin);
  if (target.origin !== origin) throw new Error('외부 로그인 복귀 경로입니다.');
  await page.goto(`${origin}/login?next=${encodeURIComponent(next)}`, { waitUntil: 'domcontentloaded' });
  const login = new URL(page.url());
  if (login.origin !== origin || login.pathname !== '/login') throw new Error('로그인 화면 주소가 다릅니다.');
  await page.locator('#auth-email').fill(owner.email);
  await page.locator('#auth-password').fill(owner.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.waitForURL(url => url.origin === origin && url.pathname === target.pathname && url.search === target.search,
    { timeout: 30_000, waitUntil: 'domcontentloaded' });
}

function matchesOwner(owner: ScreenOwner, user: { id: string; email?: string; app_metadata: Record<string, unknown> } | null) {
  return user?.id === owner.id && user.email === owner.email && user.app_metadata?.maio_screen_fixture === owner.marker;
}

export async function cleanupScreenOwner(sb: SupabaseClient, owner: ScreenOwner) {
  const { data, error } = await sb.auth.admin.getUserById(owner.id);
  const stores = () => sb.from('stores').select('id,owner_id,name,onboarded_at').eq('owner_id', owner.id).limit(2);
  const requireNoStores = async () => {
    const left = await stores();
    if (left.error || left.data?.length !== 0) throw new Error('검증 매장 잔여 여부 확인 실패');
  };
  if (error?.code === 'user_not_found' && !data?.user) return requireNoStores();
  if (error || !matchesOwner(owner, data.user)) throw new Error('검증 계정 소유권 확인 실패');
  const owned = await stores();
  if (owned.error || !owned.data || owned.data.length > 1) throw new Error('검증 매장 범위 확인 실패');
  const store = owned.data[0];
  if (store) {
    if (store.owner_id !== owner.id || store.id !== owner.storeId || store.name !== owner.store || store.onboarded_at !== null) {
      throw new Error('검증 매장 소유권 또는 상태가 다릅니다.');
    }
    // Child rows use ON DELETE CASCADE. Never delete child rows by store name.
    const removed = await sb.from('stores').delete().eq('id', owner.storeId).eq('owner_id', owner.id)
      .eq('name', owner.store).is('onboarded_at', null).select('id').single();
    if (removed.error || removed.data?.id !== owner.storeId) throw new Error('검증 매장 정리 실패');
  }
  // Auth deletion cascades too. Do not delete if another store appeared.
  const remaining = await stores();
  const checked = await sb.auth.admin.getUserById(owner.id);
  if (remaining.error || remaining.data?.length !== 0 || checked.error || !matchesOwner(owner, checked.data.user)) {
    throw new Error('검증 계정 삭제 직전 재확인 실패');
  }
  const deleted = await sb.auth.admin.deleteUser(owner.id);
  const returnedId = deleted.data?.user?.id;
  if (deleted.error || (returnedId != null && returnedId !== owner.id)) throw new Error('검증 계정 정리 실패');
  // A successful response may not echo a user. Require independent proof even when it does.
  const after = await sb.auth.admin.getUserById(owner.id);
  if (after.error?.code !== 'user_not_found' || after.data?.user) throw new Error('검증 계정 삭제 확인 실패');
  await requireNoStores();
}

export async function runScreen(sb: SupabaseClient, suite: Suite,
  work: (owner: ScreenOwner, ...others: ScreenOwner[]) => Promise<void>,
  args = process.argv, run = screenRun(args)) {
  const owners = screenOwners(suite, run);
  const cleanupOnly = args.includes('--cleanup-only');
  const created: ScreenOwner[] = [];
  let finished = false;
  if (!run.startsWith('ci:')) console.log(`이 실행만 정리할 때 --cleanup-only --run=${run}`);
  try {
    if (cleanupOnly) return;
    for (const owner of owners) {
      const { data, error } = await sb.auth.admin.createUser({
        id: owner.id, email: owner.email, password: owner.password, email_confirm: true,
        app_metadata: { maio_screen_fixture: owner.marker },
      });
      if (error || !matchesOwner(owner, data.user)) throw new Error('검증 계정 생성 또는 식별 실패');
      created.push(owner);
      const store = await sb.from('stores').insert({
        id: owner.storeId, owner_id: owner.id, name: owner.store, industry_id: 'cafe', onboarded_at: null,
      }).select('id,owner_id,onboarded_at').single();
      if (store.error || store.data?.id !== owner.storeId || store.data.owner_id !== owner.id || store.data.onboarded_at !== null) {
        throw new Error('검증 매장 생성 또는 격리 실패');
      }
    }
    await work(owners[0], ...owners.slice(1));
    finished = true;
  } finally {
    if (cleanupOnly || !finished || !args.includes('--keep')) {
      const results = await Promise.allSettled((cleanupOnly ? owners : created).map(owner => cleanupScreenOwner(sb, owner)));
      if (results.some(r => r.status === 'rejected')) throw new Error('검증 계정 정리를 완료하지 못했습니다.');
      if (cleanupOnly) console.log('정리 완료');
    }
  }
}
