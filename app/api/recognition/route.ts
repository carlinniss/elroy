import { isControlAuthorized } from '@/lib/control-auth';
import { crewGoal, hallOfFame, recordActivity, recordBook, syncShow, weeklyProgress } from '@/lib/recognition';
import { rivalry } from '@/lib/rivalries';
import { activeShowStart } from '@/lib/recognition';
import { songWinner } from '@/lib/song-requests';

export async function POST(request: Request) {
  if (!isControlAuthorized(request)) return new Response(null, { status: 401 });
  const body = await request.json().catch(() => null);
  if (body?.action === 'goal') return Response.json(await crewGoal());
  if (body?.action === 'hall') return Response.json({ detail: await hallOfFame(Number(body.arg)) });
  if (body?.action === 'stream' && typeof body.live === 'boolean') {
    const start = Date.parse(body.startedAt);
    const closing = !body.live && body.announce === true ? await activeShowStart() : null;
    const result = await syncShow(body.live, Number.isFinite(start) && start <= Date.now() ? start : 0, body.announce === true);
    return Response.json({ ...result, song: closing ? await songWinner(closing).catch(() => undefined) : undefined });
  }
  const login = typeof body?.username === 'string' ? body.username.toLowerCase() : '';
  if (!/^[a-z0-9_]{1,25}$/.test(login)) return new Response(null, { status: 400 });
  if (body.action === 'records') return Response.json({ detail: await recordBook(login, body.titles === true) });
  if (body.action === 'weekly') return Response.json({ detail: await weeklyProgress(login) });
  if (body.action === 'rival') return Response.json({ detail: await rivalry(login, String(body.arg ?? '')) });
  if (body.action === 'answer' && /^\d{10,16}$/.test(body.round)) {
    await recordActivity(login, { type: 'answer', correct: body.correct === true }, String(body.round));
  } else if (body.action === 'gift' && typeof body.id === 'string' && body.id.length > 0 && body.id.length < 100) {
    await recordActivity(login, { type: 'gift', count: 1, source: 'irc' }, body.id);
  } else if (body.action === 'raid') {
    await recordActivity(login, { type: 'raids' }, String(Math.floor(Date.now() / 60_000)));
  } else return new Response(null, { status: 400 });
  return new Response(null, { status: 204 });
}
