import { randomUUID } from 'node:crypto';
import { hasRedisStorage, redisCommand } from './redis-rest';
import { activeShowStart } from './recognition';
import { pauseForVideo, resumeAfterVideo, videoMetadata } from './video-media';
import { beginVideo, newVideos, reviewVideo, scoreVideo, stopVideo, submissionError, videoChat,
  type VideoChat, type VideoPanel, type VideoState } from './video-requests';
import { youtubeVideoId } from './youtube-request';

const key = 'elroy:video:state';
const store = globalThis as typeof globalThis & { __videoWork?: Promise<void>; __videoState?: string };

async function readVideos(): Promise<VideoState> {
  const raw = hasRedisStorage() ? await redisCommand(['GET', key]) : store.__videoState;
  const state: VideoState = typeof raw === 'string' ? JSON.parse(raw) : newVideos();
  if (hasRedisStorage()) {
    const source = await redisCommand(['GET', key + ':source']);
    state.source = typeof source === 'string' ? JSON.parse(source) : undefined;
  }
  return state;
}

// Next bundles the routes separately in the one app process. Use the same
// writer for the dashboard, OBS, chat, and the listener's disconnect check.
function change<T>(operation: (s: VideoState) => Promise<T>) {
  const work = (store.__videoWork ?? Promise.resolve()).then(async () => {
    const state = await readVideos();
    const serialize = () => JSON.stringify({ ...state, source: undefined });
    const before = serialize();
    const source = state.source;
    const value = await operation(state);
    const after = serialize();
    // Keep the frequent OBS heartbeat out of the persistent queue and its score history.
    if (hasRedisStorage()) {
      if (before !== after) await redisCommand(['SET', key, after]);
      if (source !== state.source && state.source)
        await redisCommand(['SET', key + ':source', JSON.stringify(state.source), 'EX', 15]);
    } else store.__videoState = JSON.stringify(state);
    return value;
  });
  store.__videoWork = work.then(() => {}, () => {});
  return work;
}

export async function videoActive() {
  return Boolean((await readVideos()).current);
}

export async function videoPanel(token: string): Promise<VideoPanel> {
  const s = await readVideos();
  const v = s.current;
  return { token, live: Boolean(await activeShowStart()), connected: !!s.source && Date.now() - s.source.seen <= 6000,
    open: s.open, queue: s.queue, top: s.top.slice(0, 3), note: s.note,
    current: v && { item: v.item, run: v.run, playing: v.playing, stopping: !!v.stopping, fire: v.fire.length,
      trash: v.trash.length, skip: v.skip.length } };
}

export type VideoControl = { action: 'open' | 'close' | 'approve' | 'reject' | 'play' | 'stop';
  number?: number; id?: string; seconds?: number; run?: string };

export function controlVideo(input: VideoControl) {
  return change(async s => {
    const { action, number, id } = input;
    if (action === 'open' || action === 'close') {
      s.open = action === 'open';
    } else if (action === 'stop') {
      if (!s.current || input.run !== s.current.run) throw Error('This video has already stopped.');
      stopVideo(s.current, 'Stopped by host.');
    } else if ((action === 'approve' || action === 'reject') && number && id) {
      reviewVideo(s, number, id, action, input.seconds);
    } else if (action === 'play' && number && id) {
      beginVideo(s, number, id, await activeShowStart(), randomUUID(), Date.now());
      const v = s.current!;
      v.music = await pauseForVideo().catch(() => { throw Error('Could not pause Spotify. Check playback before trying again.'); });
      v.started = Date.now();
    } else throw Error('Unknown video control.');
  });
}

export async function handleVideoChat(input: VideoChat) {
  const show = await activeShowStart();
  if (!show && !(input.command === 'vr' && input.mod && /^(on|off)$/i.test(input.arg))) return;
  // Do network I/O outside the writer. Recheck the queue after metadata arrives.
  const id = input.command === 'vr' ? youtubeVideoId(input.arg) : null;
  const meta = id && !submissionError(await readVideos(), input.username, id) ? await videoMetadata(id) : null;
  return change(async s => {
    if (id && await activeShowStart() !== show) return;
    return videoChat(s, input, async () => meta);
  });
}

async function finish(s: VideoState) {
  const v = s.current!;
  scoreVideo(s, v);
  s.current = undefined;
  if (!v.playing) {
    v.item.approved = false;
    v.item.seconds = undefined;
    v.item.votes = [];
    s.queue.unshift(v.item);
  }
  s.note = (v.reason || 'Video finished.') + (v.playing ? '' : ' Returned for review.') + await resumeAfterVideo(v.music);
}

// Ended/error is an acknowledgement that the iframe has already been removed.
// On a lost connection the player blanks itself before the server resumes music.
async function checkRun(s: VideoState, now: number) {
  const v = s.current;
  if (!v) return;
  if (!s.source || s.source.id !== v.source || now - s.source.seen > 10000) {
    stopVideo(v, 'OBS disconnected.');
    return finish(s);
  }
  if (now - v.started > (v.playing ? 315000 : 20000)) stopVideo(v, 'Player timed out.');
  if (!v.stopping && await activeShowStart() !== v.show) stopVideo(v, 'Stream ended.');
  if (v.stopping && now - v.stopping > 8000) await finish(s);
}

export async function videoWatchdog() {
  if (await videoActive()) await change(s => checkRun(s, Date.now()));
}

export type Heartbeat = { source: string; run?: string; event?: 'playing' | 'ended' | 'failed' | 'closed' };
export function videoHeartbeat(input: Heartbeat) {
  return change(async s => {
    const now = Date.now();
    await checkRun(s, now);
    if (s.source && input.source !== s.source.id && (s.current || now - s.source.seen <= 10000)) return null;
    s.source = { id: input.source, seen: now };
    const v = s.current;
    if (!v || v.source !== input.source) return null;
    if (input.run === v.run) {
      if (input.event === 'playing' && !v.stopping) v.playing = true;
      if (input.event === 'ended' || input.event === 'failed' || input.event === 'closed') {
        if (input.event === 'failed') stopVideo(v, 'YouTube could not play this video.');
        await finish(s);
        return null;
      }
    }
    return v.stopping ? { close: v.run } : { run: v.run, id: v.item.id };
  });
}
