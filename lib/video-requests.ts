import { isRankingBot } from './ranking-bots';
import { youtubeVideoId } from './youtube-request';

export const VIDEO_LIMIT = 600;
export function videoLength(seconds: number) {
  const n = Math.ceil(seconds);
  return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0');
}
export function tooLong(seconds: number) {
  return 'That video is ' + videoLength(seconds) + ', over the 10-minute limit. Try !vr with a link that’s 10:00 or shorter.';
}
export const SKIP_VOTES = 3;
export const VIDEO_INVITE = '🎬 Type !vr and one YouTube link per message (10 min max). You can have 2 videos waiting. See !vrqueue and vote with !vrvote 2. The host picks what plays.';
export type VideoItem = {
  number: number; id: string; title: string; author: string; user: string;
  seconds?: number; votes: string[];
};
export type VideoScore = Pick<VideoItem, 'title' | 'user' | 'id'> & { fire: number; trash: number };
export type VideoRun = {
  item: VideoItem; run: string; source: string; show: number; started: number; playing: boolean; waiting?: boolean;
  skip: string[]; fire: string[]; trash: string[]; stopping?: number; reason?: string;
  music?: { device: string; track: string; position: number };
};
export type VideoState = {
  open: boolean; sequence: number; queue: VideoItem[]; top: VideoScore[];
  source?: { id: string; seen: number; build?: string }; current?: VideoRun; release?: { show: number; until: number; music: VideoRun['music'] }; note?: string;
};
export type VideoPanel = {
  sourceUpdate?: 'manual' | 'pending' | 'current';
  open: boolean; live: boolean; connected: boolean; songBusy: boolean; token: string; note?: string;
  queue: VideoItem[]; top: VideoScore[];
  current?: { item: VideoItem; run: string; playing: boolean; waiting: boolean; stopping: boolean; fire: number; trash: number; skip: number };
};
export type VideoSignal = { run: string; id: string; requestedBy?: string; fire: number; trash: number };
export type VideoReply = VideoSignal | { close: string } | { reload: string } | null;
export const newVideos = (): VideoState => ({ open: false, sequence: 0, queue: [], top: [] });

export function validDuration(seconds: unknown): seconds is number {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds <= VIDEO_LIMIT;
}

export function orderedVideos(s: Pick<VideoState, 'queue'>) {
  return [...s.queue].sort((a,b) => b.votes.length - a.votes.length || a.number - b.number);
}

export function beginVideo(s: VideoState, number: number, id: string, show: number | null, run: string, now: number) {
  if (s.current) throw Error('Stop the current video first.');
  if (!show) throw Error('Playback is available during a live stream.');
  if (!s.source || now - s.source.seen > 6000) throw Error('Connect the OBS video source first.');
  const item = s.queue.find(q => q.number === number && q.id === id);
  if (!item || (item.seconds !== undefined && !validDuration(item.seconds))) throw Error('That submission is no longer playable.');
  s.queue = s.queue.filter(q => q !== item);
  s.current = { item, run, source: s.source.id, show, started: now, playing: false, skip: [], fire: [], trash: [] };
  s.note = undefined;
}

export function stopVideo(run: VideoRun, reason: string, now = Date.now()) {
  if (run.stopping) return;
  run.stopping = now;
  run.reason = reason;
}

export function scoreVideo(s: VideoState, v: VideoRun) {
  if (!v.playing || !v.fire.length || isRankingBot(v.item.user)) return;
  const { title, user, id } = v.item;
  const score = { title, user, id, fire: v.fire.length, trash: v.trash.length };
  const sorted = [...s.top, score].filter(x => !isRankingBot(x.user) && x.fire > x.trash)
    .sort((a,b) => (b.fire - b.trash) - (a.fire - a.trash) || b.fire - a.fire);
  s.top = sorted.filter((row,i) => sorted.findIndex(other => other.id === row.id) === i).slice(0, 50);
}

function waitingVideos(s: VideoState, user: string) {
  const mine = s.queue.filter(q => q.user === user);
  // A reserved or loading video can return to the queue if playback fails.
  if (s.current && !s.current.playing && s.current.item.user === user) mine.push(s.current.item);
  return mine;
}

function removalChoices(items: VideoItem[]) {
  return 'Use ' + items.map(item => '!vrremove ' + item.number).join(' or ') + ' to withdraw one.';
}

export function submissionError(s: VideoState, user: string, id: string | null) {
  if (!s.open) return 'Video requests are closed.';
  if (!id) return 'Try !vr followed by one YouTube video link (10 min max).';
  const waiting = waitingVideos(s, user.toLowerCase());
  if (waiting.length >= 2) return 'You already have 2 videos waiting. ' + removalChoices(waiting);
  if (s.queue.length >= 50) return 'The video queue is full. Try again later.';
  if (s.current?.item.id === id || s.queue.some(q => q.id === id)) return 'That video is already in the mix.';
}

export type VideoChat = { command: string; arg: string; username: string; mod: boolean };
export async function videoChat(s: VideoState, input: VideoChat, lookup: (id: string) => Promise<{ title: string; author: string; seconds?: number } | null>) {
  const { command, arg, mod } = input;
  const user = input.username.toLowerCase();
  if (!/^[a-z0-9_]{1,25}$/.test(user) || isRankingBot(user)) return;
  const reply = (text: string) => '@' + user + ' ' + text;
  if (command === 'vr' && /^(on|off)$/i.test(arg)) {
    if (!mod || s.open === (arg.toLowerCase() === 'on')) return;
    s.open = !s.open;
    return s.open ? VIDEO_INVITE : 'Video submissions closed. The video queue is saved.';
  }
  if (command === 'vr') {
    const id = youtubeVideoId(arg);
    const error = submissionError(s, user, id);
    if (error || !id) return reply(error || 'Invalid YouTube link.');
    const meta = await lookup(id);
    if (!meta) return reply('I couldn’t verify that video. Try a public YouTube video of 10 minutes or less that allows embedding.');
    if (meta.seconds && meta.seconds > VIDEO_LIMIT) return reply(tooLong(meta.seconds));
    s.queue.push({ id, number: ++s.sequence, title: meta.title, author: meta.author, seconds: meta.seconds, user, votes: [] });
    return reply('Video #' + s.sequence + ' added to !vrqueue. Only the host can play it. !vrremove ' + s.sequence + ' withdraws it.');
  }
  if (command === 'vrremove') {
    const mine = waitingVideos(s, user);
    if (!mine.length) return reply('You have no video waiting.');
    if (!arg && mine.length > 1) return reply(removalChoices(mine));
    const item = arg ? mine.find(q => String(q.number) === arg.replace(/^#/, '')) : mine[0];
    if (!item) return reply(removalChoices(mine));
    if (s.current?.item === item) {
      if (!s.current.waiting) return reply('That video is already starting.');
      delete s.current;
      s.note = 'The viewer withdrew video #' + item.number + '.';
    } else s.queue = s.queue.filter(q => q !== item);
    return reply('Removed video #' + item.number + '.');
  }
  if (command === 'vrqueue') {
    const ordered = orderedVideos(s);
    const page = Math.max(1, Math.min(Math.ceil(ordered.length / 3), Number.parseInt(arg, 10) || 1));
    const list = ordered.slice((page-1)*3, page*3).map(q => '#' + q.number + ' ' + q.title.slice(0,42) + ' @' + q.user + ' (' + q.votes.length + ')');
    return list.length ? 'Video queue • ' + list.join(' · ') + ' • !vrvote ' + ordered[0].number + ' to vote by number.' +
      (ordered.length > page*3 ? ' More: !vrqueue ' + (page+1) : '') : 'No videos waiting yet.';
  }
  if (command === 'vrtop') {
    const best = s.top.filter(x => !isRankingBot(x.user)).slice(0,3);
    return best.length ? '🔥 Top videos • ' + best.map(q => q.title.slice(0,45) + ' @' + q.user + ' (+' + (q.fire-q.trash) + ')').join(' · ')
      : 'No video winners yet. Rate a playing video with !fire or !trash.';
  }
  if (command === 'vrvote') {
    const item = orderedVideos(s).find(q => String(q.number) === arg.replace(/^#/, ''));
    if (!item) return reply('Choose a video number from !vrqueue.');
    if (item.votes.includes(user)) return;
    for (const q of s.queue) q.votes = q.votes.filter(v => v !== user);
    item.votes.push(user);
    return;
  }
  const v = s.current;
  if (!v?.playing || v.stopping) return;
  if (command === 'vskip' && !v.skip.includes(user)) {
    v.skip.push(user);
    if (v.skip.length >= SKIP_VOTES) {
      stopVideo(v, 'Skipped by chat.');
      return 'Chat voted to skip the video. The host picks what plays next.';
    }
  }
  if (command === 'fire' || command === 'trash') {
    if (v[command].includes(user)) return;
    v.fire = v.fire.filter(name => name !== user);
    v.trash = v.trash.filter(name => name !== user);
    v[command].push(user);
  }
}
