/** Check the browser Origin against the actual HTTP Host, not Next's internal
 * listening hostname (which may be localhost behind a proxy). Never trust a
 * caller-supplied forwarded-host. Browsers cannot forge Host or Origin.
 */
export function sameOriginRequest(request: { url: string; headers: { get(name: string): string | null } }): boolean {
  try {
    const raw = request.headers.get('origin'); if (!raw) return false;
    const origin = new URL(raw);
    if (origin.origin !== raw || !['https:', 'http:'].includes(origin.protocol)) return false;
    const url = new URL(request.url);
    const host = request.headers.get('host') ?? url.host;
    if (/[\s/@?#\\,]/.test(host)) return false;
    const protocol = request.headers.get('x-forwarded-proto')?.split(',')[0].trim() ?? url.protocol.slice(0, -1);
    if (!['https', 'http'].includes(protocol)) return false;
    return origin.origin === new URL(`${protocol}://${host}`).origin;
  } catch { return false; }
}

type RequestHeaders = { get(name: string): string | null };
const local = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/;

// Next can normalize 127.0.0.1 to localhost. They are different cookie origins.
// Only restore the exact port on loopback or the configured public origin.
export function appOrigin(request: { url: string; headers: RequestHeaders }, configured = process.env.NEXT_PUBLIC_APP_URL) {
  const url = new URL(request.url);
  const host = request.headers.get('host');
  if (!host || host === url.host) return url.origin;
  if (local.test(url.host) && local.test(host)) {
    try {
      const candidate = new URL(url.protocol + '//' + host);
      if (candidate.port === url.port) return candidate.origin;
    } catch { return url.origin; }
  }
  if (configured) {
    try {
      const app = new URL(configured);
      if (app.protocol === 'https:' && app.host === host) return app.origin;
    } catch { /* keep framework origin */ }
  }
  return url.origin;
}

export function mailOrigin(headers: RequestHeaders, configured = process.env.NEXT_PUBLIC_APP_URL): string | null {
  const raw = headers.get('origin') || configured;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.host !== headers.get('host') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (url.protocol === 'http:' && local.test(url.host)) return url.origin;
    if (url.protocol !== 'https:') return null;
    if (configured && new URL(configured).origin !== url.origin) return null;
    return url.origin;
  } catch { return null; }
}
