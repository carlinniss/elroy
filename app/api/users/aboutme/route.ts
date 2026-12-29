import { generateBrainText } from '@/lib/brain';
import { clampReplyLength, mapBrainErrorMessage, MAX_TWITCH_CHAT_CHARS } from '@/lib/chat-reply';
import { isControlAuthorized } from '@/lib/control-auth';
import { getElroySystemPrompt } from '@/lib/elroy-system-prompt';
import {
  buildAboutMePrompt,
  buildAboutMeUnknownPrompt,
  getUserMemoryProfile,
  profileHasMemory,
  recordUserMemory,
} from '@/lib/user-memory';
import { getFollowInfo } from '@/lib/twitch-mod';
import { guardrailFallback, isSafeToPost } from '@/lib/output-guard';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!isControlAuthorized(request)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const username = new URL(request.url).searchParams.get('username')?.trim();
    if (!username) {
      return Response.json({ error: 'username required' }, { status: 400 });
    }

    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY && !process.env.OPENAI_API_KEY) {
      return Response.json({ error: 'GOOGLE_GENERATIVE_AI_API_KEY missing' }, { status: 500 });
    }

    const [profile, follow] = await Promise.all([getUserMemoryProfile(username), getFollowInfo(username)]);
    let enrichedProfile = profile;
    if (follow?.followed_at && (!profile?.followedAt || profile.followedAt !== follow.followed_at)) {
      enrichedProfile = await recordUserMemory(username, username, {
        type: 'follow',
        followedAt: follow.followed_at,
      }) ?? profile;
    }

    const known = profileHasMemory(enrichedProfile);
    const system = getElroySystemPrompt();
    const prompt = known && enrichedProfile
      ? buildAboutMePrompt(enrichedProfile)
      : buildAboutMeUnknownPrompt(username);

    const { text } = await generateBrainText({ system, prompt });

    // Profile notes quote the viewer's own chat, so treat this output like any other brain reply.
    const intro = follow ? 'Thanks for following for ' + follow.tenure + '! ' : '';
    const memory = text.trim().split(/(?<=[.!?])\s+/).filter(line => !/\bfollow(?:ed|ing|ers?|age|time)?\b/i.test(line)).join(' ');
    const reply = clampReplyLength(intro + (memory || 'Good to have you here!'), MAX_TWITCH_CHAT_CHARS - username.length - 2);
    return Response.json({ known, text: isSafeToPost(reply) ? reply : guardrailFallback() });
  } catch (error) {
    const message = mapBrainErrorMessage(error);
    console.error('ABOUTME BRAIN ERROR:', error instanceof Error ? error.message : error);
    return Response.json({ error: message }, { status: 500 });
  }
}
