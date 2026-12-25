import { isControlAuthorized } from '@/lib/control-auth';
import { updateBounty } from '@/lib/elroy-bounty';

export async function POST(request: Request) {
  if (!isControlAuthorized(request)) return new Response(null, { status: 401 });
  return Response.json({ message: await updateBounty() });
}
