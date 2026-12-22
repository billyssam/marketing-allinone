import { metaCallback } from '@shared/channels/meta-callback';
import { createServiceClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ provider: string; action: string }> };

export async function POST(request: Request, context: Context) {
  const { provider, action } = await context.params;
  if ((provider !== 'threads' && provider !== 'facebook') ||
      (action !== 'data-deletion' && action !== 'deauthorize')) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  return metaCallback(request, provider, action, createServiceClient);
}
