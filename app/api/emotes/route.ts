import { isControlAuthorized } from '@/lib/control-auth';
import { countEmotes, emoteBoard } from '@/lib/emote-counts';
import { supportLine } from '@/lib/elroy-emotes';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  if (!isControlAuthorized(req)) return new Response(null, { status: 401 });
  return Response.json(await emoteBoard());
}

export async function POST(req: Request) {
  if (!isControlAuthorized(req)) return new Response(null, { status: 401 });
  const data = await req.json().catch(() => null);
  if (data?.action === 'support') return Response.json({ message: await supportLine() });
  if (data?.action !== 'count') return new Response(null, { status: 400 });
  await countEmotes(data.messageId, data.uses);
  return new Response(null, { status: 204 });
}
