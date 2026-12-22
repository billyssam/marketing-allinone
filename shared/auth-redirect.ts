/** Keep post-login navigation on this origin, including the draft query string. */
export function safeAuthRedirect(value: unknown, fallback = '/dashboard'): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return fallback;
  if (/[\\\u0000-\u0020]/.test(value)) return fallback;
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.startsWith('//') || /[\\\u0000-\u0020]/.test(decoded)) return fallback;
    const url = new URL(value, 'https://app.invalid');
    // URL 정규화 후에도 상대 경로여야 한다. 이동 시 pathname을 다시 해석한다.
    if (url.origin !== 'https://app.invalid' || decodeURIComponent(url.pathname).startsWith('//')) return fallback;
    return url.pathname + url.search;
  } catch {
    return fallback;
  }
}
