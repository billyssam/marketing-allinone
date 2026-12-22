import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { cleanupScreenOwner, runScreen, screenOrigin, screenOwners, screenRun } from './screen-fixture.js';

const run = 'ci:test:123:1:screens';
type FixtureUser = {id: string; email: string; app_metadata: {maio_screen_fixture: string}};
type FixtureStore = {id: string; owner_id: string; name: string; onboarded_at: string | null};

function fakeClient() {
  const users = new Map<string, FixtureUser>();
  const stores = new Map<string, FixtureStore>();
  const deleted: string[] = [];
  const faults = { failInsert: false, failRead: false, failDelete: false };
  const admin = {
    async createUser({ id, email, app_metadata }: FixtureUser) {
      assert.ok(!users.has(id));
      users.set(id, { id, email, app_metadata });
      return { data: { user: users.get(id) } };
    },
    async getUserById(id: string) {
      return users.has(id) ? { data: { user: users.get(id) } } : { error: { code: 'user_not_found' } };
    },
    async deleteUser(id: string) {
      const user = users.get(id);
      users.delete(id);
      deleted.push(id);
      return { data: { user } };
    },
  };
  const sb = { auth: { admin }, from(name: string) {
    assert.equal(name, 'stores');
    const filters = new Map<keyof FixtureStore, string | null>();
    let insert: FixtureStore | undefined;
    let remove = false;
    const query = {
      select() { return this; },
      insert(row: FixtureStore) { insert = row; return this; },
      delete() { remove = true; return this; },
      eq(field: keyof FixtureStore, value: string) { filters.set(field, value); return this; },
      is(field: keyof FixtureStore, value: null) { filters.set(field, value); return this; },
      async limit(limit: number) {
        assert.ok(filters.has('owner_id'));
        if (faults.failRead) return { error: true };
        return { data: [...stores.values()].filter(s => s.owner_id === filters.get('owner_id')).slice(0, limit) };
      },
      async single() {
        if (insert) {
          if (faults.failInsert) return { error: true };
          stores.set(insert.id, insert);
          return { data: insert };
        }
        assert.ok(remove);
        const row = stores.get(filters.get('id')!);
        assert.ok(row);
        assert.deepEqual(Object.fromEntries(filters), {
          id: row.id, owner_id: row.owner_id, name: row.name, onboarded_at: row.onboarded_at,
        });
        assert.equal(row.onboarded_at, null);
        if (faults.failDelete) return { error: true };
        stores.delete(row.id);
        deleted.push(row.id);
        return { data: row };
      },
    };
    return query;
  } } as unknown as SupabaseClient;
  return { sb, stores, users, deleted, faults };
}

test('Screen CI scopes are repeatable for cleanup, isolated by script, attempt and owner, with fresh passwords', () => {
  const env = { GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'test', GITHUB_JOB: 'screens' };
  assert.equal(screenRun([], env), run);
  assert.equal(screenRun(['--cleanup-only'], env), run);
  const first = screenOwners('reply', run);
  const repeat = screenOwners('reply', run);
  assert.equal(first[0].id, repeat[0].id);
  assert.ok(first[0].password !== repeat[0].password);
  const owners = [...first, ...screenOwners('reply', screenRun([], { ...env, GITHUB_RUN_ATTEMPT: '2' })),
    ...screenOwners('dashboard', run), ...screenOwners('extension', run), ...screenOwners('channels', run),
    ...screenOwners('regulars', run)];
  for (const field of ['id', 'storeId', 'email', 'marker'] as const) {
    assert.equal(new Set(owners.map(owner => owner[field])).size, owners.length);
  }
  const local = screenRun([], {});
  assert.equal(screenRun(['--cleanup-only', '--run=' + local], {}), local);
  assert.throws(() => screenRun(['--cleanup-only'], {}));
});

test('Credential entry is limited to the product origin and loopback development', () => {
  assert.equal(screenOrigin('http://localhost:3500/'), 'http://localhost:3500');
  assert.equal(screenOrigin('https://marketing-allinone.vercel.app/'), 'https://marketing-allinone.vercel.app');
  for (const url of ['https://marketing-allinone.vercel.app.example.com', 'http://marketing-allinone.vercel.app',
    'https://user@example.com', 'https://marketing-allinone.vercel.app/path', 'https://example.com']) {
    assert.throws(() => screenOrigin(url));
  }
});

test('Screen data remains excluded from daily generation and only the two current QA owners are cleaned on failure', async () => {
  const f = fakeClient();
  const target = screenOwners('reply', run)[0];
  const unrelated = { id: 'other-store', owner_id: 'other-owner', name: target.store, onboarded_at: null };
  f.stores.set(unrelated.id, unrelated);
  await assert.rejects(runScreen(f.sb, 'reply', async (mine, other) => {
    assert.notEqual(mine.id, other.id);
    for (const owner of [mine, other]) assert.equal(f.stores.get(owner.storeId)?.onboarded_at, null);
    throw new Error('browser setup failed');
  }, [], run), /browser setup failed/);
  assert.equal(f.users.size, 0);
  assert.equal(f.deleted.length, 4);
  assert.deepEqual([...f.stores.values()], [unrelated]);
});

test('Store insertion failure cleans only the account already created', async () => {
  const f = fakeClient();
  f.faults.failInsert = true;
  await assert.rejects(runScreen(f.sb, 'channels', async () => assert.fail(), [], run));
  assert.deepEqual(f.deleted, [screenOwners('channels', run)[0].id]);
});

test('A missing or altered owner marker, unexpected store, onboarding or DB failure stops cleanup', async () => {
  for (const fault of ['email', 'marker', 'renamed', 'extra', 'onboarded', 'read', 'delete']) {
    const f = fakeClient();
    const owner = screenOwners('dashboard', run)[0];
    await runScreen(f.sb, 'dashboard', async () => {}, ['--keep'], run);
    const user = f.users.get(owner.id)!;
    const store = f.stores.get(owner.storeId)!;
    if (fault === 'email') user.email = 'unrelated@example.com';
    if (fault === 'marker') user.app_metadata.maio_screen_fixture = 'different';
    if (fault === 'renamed') store.name = '변경된 이름';
    if (fault === 'extra') f.stores.set('extra', { ...store, id: 'extra' });
    if (fault === 'onboarded') store.onboarded_at = new Date().toISOString();
    if (fault === 'read') f.faults.failRead = true;
    if (fault === 'delete') f.faults.failDelete = true;
    await assert.rejects(cleanupScreenOwner(f.sb, owner));
    assert.equal(f.deleted.length, 0, fault);
  }
});

test('An empty Auth deletion response succeeds only after the owner and store are confirmed gone', async () => {
  for (const outcome of ['gone', 'still-present', 'wrong-id', 'unknown', 'store-left'] as const) {
    const f = fakeClient();
    const owner = screenOwners('dashboard', run)[0];
    await runScreen(f.sb, 'dashboard', async () => {}, ['--keep'], run);
    const admin = f.sb.auth.admin;
    const del = admin.deleteUser.bind(admin);
    admin.deleteUser = async (id: string) => {
      if (outcome !== 'still-present') await del(id);
      if (outcome === 'unknown') f.faults.failRead = true;
      if (outcome === 'store-left') f.stores.set('left', {
        id: 'left', owner_id: owner.id, name: 'left', onboarded_at: null,
      });
      return { data: { user: outcome === 'wrong-id' ? { id: 'wrong' } : {} }, error: null } as Awaited<ReturnType<typeof del>>;
    };
    if (outcome === 'gone') await cleanupScreenOwner(f.sb, owner);
    else await assert.rejects(cleanupScreenOwner(f.sb, owner), outcome);
  }
});

test('CI cleanup-only after an interruption is idempotent, never seeds accounts, and scopes to the same run', async () => {
  const f = fakeClient();
  await runScreen(f.sb, 'extension', async () => {}, ['--keep'], run);
  const cleanup = (key: string) => runScreen(f.sb, 'extension', async () => assert.fail(), ['--cleanup-only'], key);
  await cleanup(run + '-other');
  assert.equal(f.deleted.length, 0);
  await cleanup(run);
  await cleanup(run);
  assert.equal(f.deleted.length, 2);
  assert.equal(f.users.size + f.stores.size, 0);
});
