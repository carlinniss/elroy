import { isControlAuthorized } from '@/lib/control-auth';
import { lookupFollow } from '@/lib/twitch-mod';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!isControlAuthorized(request)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const username = new URL(request.url).searchParams.get('username')?.trim().replace(/^@/, '').toLowerCase();
  if (!username || !/^[a-z0-9_]{1,25}$/.test(username)) {
    return Response.json({ error: 'username required' }, { status: 400 });
  }

  const result = await lookupFollow(username);
  return result ? Response.json(result)
    : Response.json({ following: null, error: 'Follow date unavailable' }, { status: 503 });
}
