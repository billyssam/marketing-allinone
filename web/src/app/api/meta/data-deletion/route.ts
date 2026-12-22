import { metaCallback } from '@shared/channels/meta-callback';
import { createServiceClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';

export function POST(request: Request) {
  return metaCallback(request, 'meta', 'data-deletion', createServiceClient);
}

export function GET() {
  return Response.json({ ok: true, note: 'Meta Data Deletion Request Callback. POST signed_request only.' });
}
