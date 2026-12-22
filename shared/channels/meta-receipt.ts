import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const kinds = ['meta', 'facebook', 'threads'] as const;
type ReceiptKind = typeof kinds[number];
const format = /^md1\.(meta|facebook|threads)\.(0|[1-9][0-9]{0,15})\.[a-f0-9]{32}\.([A-Za-z0-9_-]{43})$/;

function validTime(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function signature(body: string, secret: string) {
  return createHmac('sha256', secret)
    .update('maio:meta-connection-cleanup:completed:v1\0')
    .update(body)
    .digest('base64url');
}

/** Issue only after the callback has confirmed cleanup. No owner or account data goes in the URL. */
export function issueMetaReceipt(kind: ReceiptKind, secret: string, now = Date.now()): string {
  if (!kinds.includes(kind) || typeof secret !== 'string' || !secret.trim() || !validTime(now)) {
    throw new Error('연결 정리 확인 코드를 발급할 수 없습니다.');
  }
  const body = `md1.${kind}.${now}.${randomBytes(16).toString('hex')}`;
  return `${body}.${signature(body, secret)}`;
}

/** Historical confirmation only. A later reconnection does not invalidate a past cleanup. */
export function verifyMetaReceipt(
  code: string, secrets: Partial<Record<ReceiptKind, string>>, now = Date.now(),
): { kind: ReceiptKind; completedAt: number } | null {
  if (typeof code !== 'string' || code.length > 106 || !validTime(now)) return null;
  const match = format.exec(code);
  if (!match) return null;
  const kind = match[1] as ReceiptKind;
  const completedAt = Number(match[2]);
  const secret = secrets?.[kind];
  if (typeof secret !== 'string' || !secret.trim() || !validTime(completedAt) || completedAt > now) return null;
  const expected = signature(code.slice(0, code.lastIndexOf('.')), secret);
  // Compare the exact 43 ASCII characters so noncanonical encodings cannot pass.
  if (!timingSafeEqual(Buffer.from(match[3], 'ascii'), Buffer.from(expected, 'ascii'))) return null;
  return { kind, completedAt };
}
