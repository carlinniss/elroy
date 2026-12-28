import { isControlAuthorized } from '@/lib/control-auth';
import { creditChat, getViewerRanks } from '@/lib/viewer-ranks';
import { isOffensiveUsername } from '@/lib/offensive-username';
import { automaticSpotlight, viewerStats } from '@/lib/viewer-spotlight';
import { isRankingBot } from '@/lib/ranking-bots';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!isControlAuthorized(request)) return new Response(null, { status: 401 });
  const login = new URL(request.url).searchParams.get('username')?.toLowerCase();
  if (login !== undefined) {
    if (!/^[a-z0-9_]{1,25}$/.test(login) || isOffensiveUsername(login)) return new Response(null, { status: 400 });
    return Response.json(isRankingBot(login) ? { username: login, detail: '' } : await viewerStats(login));
  }
  return Response.json(await getViewerRanks());
}

export async function POST(request: Request) {
  if (!isControlAuthorized(request)) return new Response(null, { status: 401 });
  const body = await request.json().catch(() => null);
  const login = typeof body?.username === 'string' ? body.username.toLowerCase() : '';
  if (!/^[a-z0-9_]{1,25}$/.test(login) || isOffensiveUsername(login)) return new Response(null, { status: 400 });
  if (isRankingBot(login)) return new Response(null, { status: 204 });
  const scores = body.command === true ? { chat: 0, regulars: 0 } : await creditChat(login);
  if (scores && body.live === true) {
    const card = await automaticSpotlight(login, typeof body.userId === 'string' ? body.userId : undefined, scores,
      body.firstTime === true, body.announce !== false);
    if (card) return Response.json(card);
  }
  return new Response(null, { status: 204 });
}
