import { hasPanelSession, signInPanel, signOutPanel } from '@/lib/panel-auth';

export const dynamic = 'force-dynamic';

function result(ok: boolean, cookie?: string) {
  const headers = new Headers({ 'Cache-Control': 'private, no-store' });
  if (cookie) headers.set('Set-Cookie', cookie);
  return Response.json({ ok }, { status: ok ? 200 : 401, headers });
}

export async function GET(req: Request) {
  return result(await hasPanelSession(req));
}

export async function POST(req: Request) {
  const cookie = await signInPanel(req);
  return result(!!cookie, cookie);
}

export async function DELETE(req: Request) {
  const cookie = await signOutPanel(req);
  return result(!!cookie, cookie);
}
