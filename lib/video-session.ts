import { fetchSpotifyNowPlaying, type SpotifyNowPlayingSnapshot } from './spotify';
import { storedSongs, songInProgress } from './request-turn';
import { readyToSend } from './song-lineup';
import { randomUUID } from 'node:crypto';
import { hasRedisStorage, redisCommand } from './redis-rest';
import { activeShowStart } from './recognition';
import { lookupVideoLength, pauseForVideo, resumeAfterVideo, videoMetadata } from './video-media';
import { beginVideo, newVideos, scoreVideo, stopVideo, submissionError, videoChat, VIDEO_LIMIT, tooLong, validDuration,
  type VideoChat, type VideoPanel, type VideoState } from './video-requests';
import { youtubeVideoId } from './youtube-request';
import { isOffensiveUsername } from './offensive-username';
import type { VideoReply, VideoSignal } from './video-requests';
import { getBuildId } from './build-version';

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
  const v = (await readVideos()).current;
  return !!v && !v.waiting;
}

async function startOrWait(s: VideoState) {
  const v = s.current!;
  const p = await fetchSpotifyNowPlaying(true);
  if (songInProgress(await storedSongs(), p, v.show)) {
    v.waiting = true;
    return;
  }
  if (await activeShowStart() !== v.show) throw Error('Playback is available during a live stream.');
  v.music = await pauseForVideo(p).catch(() => { throw Error('Could not pause Spotify. Check playback before trying again.'); });
  delete s.release;
  delete v.waiting;
  v.started = Date.now();
}

// Called under the same queue lock as the host's Play click and song starts.
export async function videoTurn(p: SpotifyNowPlayingSnapshot, show: number) {
  const s = await readVideos();
  if (s.current?.waiting && !songInProgress(await storedSongs(), p, show)) {
    return change(async fresh => {
      await checkRun(fresh, Date.now());
      if (fresh.current?.waiting && fresh.current.show === show) await startOrWait(fresh);
      return { active: !!fresh.current && !fresh.current.waiting, waiting: !!fresh.current?.waiting, released: false };
    });
  }
  const r = s.release;
  return { active: !!s.current && !s.current.waiting, waiting: !!s.current?.waiting,
    released: !!(r?.music && r.show === show && r.until > Date.now() && r.music.device === p.deviceId &&
      r.music.track === p.track?.id && p.track.progressMs != null && Math.abs(r.music.position - p.track.progressMs) <= 5000) };
}

export async function videoPanel(token: string, chat = false): Promise<VideoPanel> {
  const s = await readVideos();
  const v = s.current;
  const show = await activeShowStart();
  // Backfill older requests in the panel only. Never delay an OBS heartbeat.
  if (!chat) {
    const items = v ? [v.item, ...s.queue] : s.queue;
    await Promise.all(items.filter(item => !item.seconds).slice(0, 5).map(async item => {
      item.seconds = await lookupVideoLength(item.id);
    }));
  }
  const songs = show && !chat && !v && s.queue.length ? await storedSongs() : undefined;
  const songBusy = Boolean(show && songs && songInProgress(songs, await fetchSpotifyNowPlaying(), show));
  return { token, songBusy, live: Boolean(show), connected: !!s.source && Date.now() - s.source.seen <= 6000,
    sourceUpdate: !s.source?.build ? 'manual' : s.source.build === getBuildId() ? 'current' : 'pending',
    open: s.open, queue: s.queue, top: s.top.slice(0, 3), note: s.note,
    current: v && { item: v.item, run: v.run, playing: v.playing, waiting: !!v.waiting, stopping: !!v.stopping, fire: v.fire.length,
      trash: v.trash.length, skip: v.skip.length } };
}

export type VideoControl = { action: 'open' | 'close' | 'reject' | 'play' | 'stop' | 'duration';
  number?: number; id?: string; run?: string; seconds?: number };

export function controlVideo(input: VideoControl) {
  return change(async s => {
    const { action, number, id } = input;
    if (action === 'open' || action === 'close') {
      s.open = action === 'open';
    } else if (action === 'stop') {
      if (!s.current || input.run !== s.current.run) throw Error('This video has already stopped.');
      if (s.current.waiting) cancelWaiting(s, 'Video selection cancelled.');
      else stopVideo(s.current, 'Stopped by host.');
    } else if (action === 'duration' && number && id) {
      const item = s.queue.find(q => q.number === number && q.id === id);
      if (!item) return;
      if (validDuration(input.seconds)) item.seconds = input.seconds;
      else if (typeof input.seconds === 'number' && Number.isFinite(input.seconds) && input.seconds > VIDEO_LIMIT) {
        s.queue = s.queue.filter(q => q !== item);
        s.note = 'Video #' + number + ' removed. ' + tooLong(input.seconds);
        if (await activeShowStart()) return '@' + item.user + ' ' + tooLong(input.seconds);
      }
    } else if (action === 'reject' && number && id) {
      s.queue = s.queue.filter(item => item.number !== number || item.id !== id);
    } else if (action === 'play' && number && id) {
      beginVideo(s, number, id, await activeShowStart(), randomUUID(), Date.now());
      await startOrWait(s);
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

function cancelWaiting(s: VideoState, reason: string) {
  s.queue.unshift(s.current!.item);
  delete s.current;
  s.note = reason;
}

async function finish(s: VideoState, rejected = false) {
  const v = s.current!;
  scoreVideo(s, v);
  s.current = undefined;
  if (!v.playing && !rejected) {
    s.queue.unshift(v.item);
  }
  s.note = (v.reason || 'Video finished.') + (v.playing || rejected ? '' : ' Returned to queue.');
  const songs = await storedSongs();
  if (v.music && songs?.enabled && !songs.held && songs.direct !== false && !songs.pushed &&
      (!songs.pinnedDevice || songs.pinnedDevice === v.music.device) && songs.queue.some(item => readyToSend(songs, item)) &&
      await activeShowStart() === v.show) {
    // Don't briefly restart the host's song before starting a waiting request.
    s.release = { show: v.show, until: Date.now() + 90000, music: v.music };
    s.note += ' Spotify requests next.';
  } else s.note += await resumeAfterVideo(v.music);
}

// Ended/error is an acknowledgement that the iframe has already been removed.
// On a lost connection the player blanks itself before the server resumes music.
async function checkRun(s: VideoState, now: number) {
  const v = s.current;
  if (!v) return;
  if (v.waiting) {
    if (!s.source || s.source.id !== v.source || now - s.source.seen > 10000 || await activeShowStart() !== v.show)
      cancelWaiting(s, 'Selection cancelled because the stream or video source disconnected.');
    return;
  }
  if (!s.source || s.source.id !== v.source || now - s.source.seen > 10000) {
    stopVideo(v, 'OBS disconnected.');
    return finish(s);
  }
  if (now - v.started > (v.playing ? (VIDEO_LIMIT + 20) * 1000 : 20000)) stopVideo(v, 'Player timed out.');
  if (!v.stopping && await activeShowStart() !== v.show) stopVideo(v, 'Stream ended.');
  if (v.stopping && now - v.stopping > 8000) await finish(s);
}

export async function videoWatchdog() {
  if ((await readVideos()).current) await change(s => checkRun(s, Date.now()));
}

export type Heartbeat = { source: string; run?: string; seconds?: number; event?: 'playing' | 'ended' | 'failed' | 'closed' | 'long';
  build?: string; canReload?: boolean };
export function videoHeartbeat(input: Heartbeat): Promise<VideoReply | { notice: string }> {
  return change(async s => {
    const now = Date.now();
    await checkRun(s, now);
    if (s.source && input.source !== s.source.id && (s.current || now - s.source.seen <= 10000)) return null;
    const build = typeof input.build === 'string' && /^[a-z0-9._-]{1,64}$/i.test(input.build) ? input.build : undefined;
    s.source = { id: input.source, seen: now, build };
    const v = s.current;
    // A null playback signal can also mean a video is reserved behind Spotify.
    // Decide inside the same lock as Play and release the old source before navigation.
    const latest = getBuildId();
    if (!v && !input.run && !input.event && input.canReload === true && build && latest !== 'dev' && build !== latest) {
      s.source.seen = 0;
      return { reload: latest };
    }
    if (!v || v.waiting || v.source !== input.source) return null;
    if (input.run === v.run) {
      if (input.event === 'playing' && !v.stopping) {
        v.playing = true;
        if (validDuration(input.seconds)) v.item.seconds = input.seconds;
      }
      if (input.event === 'long' && !v.stopping && typeof input.seconds === 'number' &&
          Number.isFinite(input.seconds) && input.seconds > VIDEO_LIMIT) {
        const message = tooLong(input.seconds);
        stopVideo(v, 'Video #' + v.item.number + ' removed. ' + message);
        await finish(s, true);
        return { notice: '@' + v.item.user + ' ' + message };
      }
      if (input.event === 'ended' || input.event === 'failed' || input.event === 'closed') {
        if (input.event === 'failed') stopVideo(v, 'YouTube could not play this video.');
        await finish(s);
        return null;
      }
    }
    if (v.stopping) return { close: v.run };
    const signal: VideoSignal = { run: v.run, id: v.item.id, fire: v.fire.length, trash: v.trash.length };
    if (!isOffensiveUsername(v.item.user)) signal.requestedBy = v.item.user;
    return signal;
  });
}
