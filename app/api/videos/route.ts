import { createHmac } from 'node:crypto';
import { after } from 'next/server';
import { isSafeToPost } from '@/lib/output-guard';
import { sendTwitchChatMessage } from '@/lib/twitch-chat';
import { appendTranscript } from '@/lib/transcript';
import { getControlSecret } from '@/lib/control-auth';
import { isPanelAuthorized } from '@/lib/panel-auth';
import { controlVideo, handleVideoChat, videoHeartbeat, videoPanel } from '@/lib/video-session';
import { advanceSongRequests, withQueue } from '@/lib/song-requests';

export const dynamic = 'force-dynamic';
const denied = () => new Response(null, { status: 401 });
const invalid = () => new Response(null, { status: 400 });
const json = (value: unknown) => Response.json(value, { headers: { 'Cache-Control': 'private, no-store' } });

// Only the transition that removed the overlong item produces a notice.
function notifyRequester(message: string) {
  if (!isSafeToPost(message)) return;
  after(async () => {
    try {
      await sendTwitchChatMessage(message);
      await appendTranscript(message);
    } catch { console.warn('Video length notification unavailable'); }
  });
}

// The dedicated source may only receive the host-selected run and report its status.
function sourceToken() {
  return createHmac('sha256', getControlSecret()).update('elroy:video-source:v1').digest('hex');
}

export async function GET(request: Request) {
  if (!getControlSecret() || !await isPanelAuthorized(request)) return denied();
  const chat = new URL(request.url).searchParams.has('chat');
  const panel = await videoPanel(sourceToken(), chat);
  if (chat) {
    return json({ open: panel.open, run: panel.current?.playing && !panel.current.stopping ? panel.current.run : null,
      user: panel.current?.item.user });
  }
  return json(panel);
}

export async function POST(request: Request) {
  if (!getControlSecret()) return denied();
  const player = request.headers.get('authorization') === 'Bearer ' + sourceToken();
  if (!player && !await isPanelAuthorized(request)) return denied();
  const data = await request.json().catch(() => null);
  if (!data || typeof data.action !== 'string') return invalid();
  try {
    if (player) {
      if (data.action !== 'heartbeat' || typeof data.source !== 'string' || !/^[a-f0-9-]{36}$/.test(data.source)) return denied();
      const result = await videoHeartbeat(data);
      const rejected = result && 'notice' in result;
      if (rejected) notifyRequester(result.notice);
      if ((!result || rejected) && ['ended','failed','closed','long'].includes(data.event)) {
        await advanceSongRequests(undefined, { deliver: false }).catch(() => {});
      }
      return json(rejected ? null : result);
    }
    if (data.action === 'chat') {
      if (typeof data.username !== 'string' || typeof data.arg !== 'string' || data.arg.length > 500 ||
          !['vr','vrqueue','vrremove','vrvote','vskip','fire','trash','vrtop'].includes(data.command)) return invalid();
      return json({ message: await handleVideoChat({ command: data.command, arg: data.arg.trim(),
        username: data.username.toLowerCase(), mod: data.mod === true }) });
    }
    const notice = data.action === 'play' ? await withQueue(() => controlVideo(data)) : await controlVideo(data);
    if (notice) notifyRequester(notice);
    return json({ ok: true });
  } catch (error) {
    const message = error instanceof Error && /^(That submission|This video|Stop the current|Playback is available|Connect the OBS|Could not pause Spotify)/.test(error.message)
      ? error.message : 'Video request unavailable. Refresh the queue and try again.';
    return Response.json({ error: message }, { status: 409 });
  }
}
