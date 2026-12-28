import { formatCombinedTrivia, combinedTriviaLeaders } from '@/lib/trivia-scores';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const leaders = await combinedTriviaLeaders();
    return Response.json({ seasonId: 'all-time', leaders, message: formatCombinedTrivia(leaders) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Trivia lookup failed';
    return Response.json({ error: message }, { status: 500 });
  }
}
