import { isControlAuthorized } from '@/lib/control-auth';
import { creditChat, getViewerRanks } from '@/lib/viewer-ranks';
import { isOffensiveUsername } from '@/lib/offensive-username';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!isControlAuthorized(request)) return new Response(null, { status: 401 });
  return Response.json(await getViewerRanks());
}

export async function POST(request: Request) {
  if (!isControlAuthorized(request)) return new Response(null, { status: 401 });
  const body = await request.json().catch(() => null);
  const login = typeof body?.username === 'string' ? body.username.toLowerCase() : '';
  if (!/^[a-z0-9_]{1,25}$/.test(login) || isOffensiveUsername(login)) return new Response(null, { status: 400 });
  await creditChat(login);
  return new Response(null, { status: 204 });
}
