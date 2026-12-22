import 'dotenv/config';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import assert from 'node:assert/strict';
import { cors } from 'hono/cors';

const app = new Hono();

app.use('*', async (c, next) => {
  await next();
  // Never log OAuth query strings or user-supplied credentials.
  console.log(c.req.method, c.req.routePath, c.res.status);
});
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
app.use('*', cors({
  origin: (origin) => {
    if (!origin) return null;
    return origin === WEB_ORIGIN ? origin : null;
  },
  credentials: true,
}));

import { channelsRoute } from './routes/channels.js';

app.get('/', (c) => c.text('마케팅올인원 API 서버 v0.1'));
app.get('/health', (c) => c.json({ ok: true, ts: new Date().toISOString() }));
app.route('/channels', channelsRoute);

const smoke = process.argv.includes('--smoke-test');
const server = serve({
  fetch: app.fetch,
  port: smoke ? 0 : Number(process.env.PORT ?? 4000),
  ...(smoke ? { hostname: '127.0.0.1' } : {}),
}, async ({ port }) => {
  if (!smoke) {
    console.log(`마케팅올인원 API 시작 · 포트 ${port}`);
    return;
  }
  // Exercise the actual distribution entrypoint, with no database, OAuth or worker startup.
  try {
    const local = (path: string, method = 'GET') => fetch(`http://127.0.0.1:${port}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(5000), headers: { connection: 'close' },
    });
    const health = await local('/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const catalog = await local('/channels');
    assert.equal(catalog.status, 200);
    const channels = await catalog.json();
    assert.ok(Array.isArray(channels) && channels.some(row => row.id === 'naver_blog'));
    for (const action of ['publish', 'connect']) {
      assert.equal((await local('/channels/instagram/' + action, 'POST')).status, 410);
    }
    console.log('Local API startup checks passed (4/4)');
  } catch (error) {
    console.error('Local API startup check failed', error instanceof Error ? error.message : 'unknown');
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
