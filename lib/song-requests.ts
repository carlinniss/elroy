/**
 * Chat song requests on Spotify (!sr).
 *
 * Spotify's API can add to the queue but can't remove from it, so Elroy keeps his own request
 * line and hands Spotify ONE song at a time on the first eligible playback poll. Until a song is
 * handed over, mods can list and remove it. The handed-over song is "locked in" — !skip it when it plays.
 *
 * Request limits scale with standing in the channel: mods > VIPs > subs > regular followers > new viewers.
 */
import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import { fetchSpotifyNowPlaying, spotifyUserFetch, type SpotifyNowPlayingSnapshot } from '@/lib/spotify';
import { getFollowInfo } from '@/lib/twitch-mod';
import { SONG_REQUEST_INVITE } from '@/lib/bot-commands';
import type { SongPickMenu } from '@/lib/song-pick';
import { matchesVideo, readVideoSong, youtubeVideoId } from '@/lib/youtube-request';
import { activeShowStart, goldenEligible, recordActivity } from '@/lib/recognition';
import { STATE_KEY, songInProgress, songStore as globalStore, storedSongs } from './request-turn';
import { videoActive, videoTurn } from '@/lib/video-session';
import { isOffensiveUsername } from '@/lib/offensive-username';
import { artistResting, emptyPlaybackLine, fromTrack, isBlocked, manageLineup, notePlay, playlistTurn, preceding, readyToSend, recentlyPlayed, sameSong, upcoming, waitLabel, type Lineup } from '@/lib/song-lineup';
import { bookmarks, djStats, rateSong, winnerCard, type SongScores } from '@/lib/song-community';
import { atStandby, clearStreamRepeat, invalidateLine, spotifyLine, startFromStandby, stillLive, verifiedLine, type SpotifyLine } from '@/lib/spotify-lineup';

export const MAX_QUEUE = 20;
export const MAX_DURATION_MS = 7 * 60_000;
const INTRO_WHEN_REMAINING_MS = 25_000;
const STALE_PUSH_MS = 20 * 60_000;
const SKIP_DEBOUNCE_MS = 8_000;
/** Followers of at least this long count as regulars. */
const REGULAR_FOLLOW_MS = 3 * 24 * 60 * 60_000;

export type RequesterRole = 'mod' | 'vip' | 'sub' | 'viewer';
export type RequesterTier = 'mod' | 'vip' | 'sub' | 'regular' | 'new';

/** Pending requests allowed at once, and time between requests, per tier. */
export const TIER_LIMITS: Record<RequesterTier, { maxPending: number; cooldownMs: number; label: string }> = {
  mod: { maxPending: 5, cooldownMs: 0, label: 'mod' },
  vip: { maxPending: 3, cooldownMs: 60_000, label: 'VIP' },
  sub: { maxPending: 3, cooldownMs: 2 * 60_000, label: 'sub' },
  regular: { maxPending: 2, cooldownMs: 3 * 60_000, label: 'regular' },
  new: { maxPending: 1, cooldownMs: 10 * 60_000, label: 'new viewer' },
};

export type SongRequest = {
  id: string;
  trackId: string;
  uri: string;
  name: string;
  artists: string;
  durationMs: number;
  releaseYear?: string;
  requestedBy: string;
  requestedByDisplay: string;
  requestedAt: number;
  /** Only a confirmed queue write earns a ballot. Manual matches still earn listener credit. */
  queuedByElroy?: { show: number; deviceId: string };
  credited?: boolean;
  dedication?: string;
  introduced?: boolean;
  shuffle?: number;
  golden?: boolean;
  /** Already brought back once after an accidental skip. */
  recovered?: boolean;
};

export type SongRequestState = Lineup & SongScores & {
  missingSince?: number;
  syncHold?: boolean;
  repeatRetry?: { device: string; at: number };
  standbyRetryAt?: number;
  endingRequest?: { requestId: string; deviceId: string; show: number; due: number };
  vote?: SongVote;
  enabled: boolean;
  held?: boolean;
  timedBreak?: { until: number; enabled: boolean; held: boolean };
  protectedTrack?: { id: string; deviceId: string };
  pinnedDevice?: string;
  lastTurn?: Record<string, number>;
  priorityId?: string;
  choices?: Record<string, { expires: number; tracks: SpotifyApiTrack[]; dedication?: string }>;
  missed?: SongRequest;
  queue: SongRequest[];
  /** Handed to Spotify's queue; can no longer be removed, only skipped once it plays. */
  pushed: (SongRequest & { direct?: boolean; pushedAt: number; /** Track that was playing when we handed it off. */ fromTrackId?: string; /** When that track was due to end. */ fromEndsAt?: number }) | null;
  playing: SongRequest | null;
  lastRequestAt: Record<string, number>;
  /** Last request whose handoff failed and was already reported — never re-announce it. */
  lastPushErrorId?: string;
  /** Don't retry a failed handoff before this time. */
  pushRetryAt?: number;
  /** Last !skip — a second !skip within a few seconds is ignored (two mods skipping the same song). */
  lastSkipAt?: number;
  /**
   * Chat lines + intro produced by a server-side tick, waiting for the overlay to post/speak them.
   * The listener container ticks every few seconds; the overlay collects these on its next poll.
   */
  outbox?: { messages: string[]; intro: SongRequest | null };
};

export type SongRequestAction =
  | { action: 'standby'; username: string; target: string }
  | { action: 'manage'; username: string; isMod: boolean; command: string }
  | { action: 'info'; username: string; command: 'next' | 'mysongs' | 'lastsong' | 'recent' | 'favorites' | 'save' | 'dj' | 'djs' | 'songofthestream'; page?: number }
  | { action: 'break'; username: string; isMod: boolean; minutes: number }
  | { action: 'status'; username: string }
  | { action: 'protect'; username: string }
  | { action: 'vote'; username: string; choice: 'sucks' | 'keep'; trackId: string; deviceId: string; startedAt: number }
  | { action: 'request'; username: string; displayName?: string; role: RequesterRole; query: string; numberReplies?: boolean }
  | { action: 'pin'; username: string }
  | { action: 'unpin'; username: string }
  | { action: 'hold'; username: string }
  | { action: 'resume'; username: string }
  | { action: 'replay'; username: string }
  | { action: 'list'; username: string }
  | { action: 'wrongsong'; username: string; displayName?: string }
  | { action: 'remove'; username: string; isMod: boolean; target: string }
  | { action: 'skip'; username: string; isMod: boolean }
  | { action: 'clear'; username: string; isMod: boolean }
  | { action: 'toggle'; username: string; isMod: boolean; enabled: boolean };

export type VoteCount = { skip: number; keep: number };
type SongVote = {
  show: number; requestId: string; trackId: string; deviceId: string; startedAt: number;
  choices: Record<string, 'sucks' | 'keep'>; closed?: boolean;
};
export type SongRequestResult = { ok: boolean; messages: string[]; votes?: VoteCount; pickMenu?: SongPickMenu };

// ── state ────────────────────────────────────────────────────────────────────

export function emptySongRequestState(): SongRequestState {
  return { enabled: true, direct: true, rotation: false, queue: [], pushed: null, playing: null, lastRequestAt: {} };
}

async function loadState(): Promise<SongRequestState> {
  const state = { ...emptySongRequestState(), ...await storedSongs() };
  // Older queues have rotation enabled. Preserve the queue, but switch to request priority once.
  if (state.direct) state.rotation = false;
  // Persist an absolute deadline so an OBS reload or server restart cannot lose the timer.
  if (state.timedBreak && state.timedBreak.until <= Date.now()) {
    state.enabled = state.timedBreak.enabled;
    state.held = state.timedBreak.held;
    delete state.timedBreak;
  }
  state.queue = fairQueue(state);
  return state;
}

async function saveState(state: SongRequestState) {
  // Keep the cooldown map from growing forever.
  const cutoff = Date.now() - 60 * 60_000;
  if (state.history) state.history = state.history.filter((play, index) => index < 5 || play.at >= cutoff);
  if (!state.pushed && !state.queue.length) {
    delete state.syncHold;
    delete state.pushRetryAt;
  }
  if (state.choices) state.choices = Object.fromEntries(Object.entries(state.choices).filter(([, choice]) => choice.expires > Date.now()));
  if (state.lastTurn) state.lastTurn = Object.fromEntries(Object.entries(state.lastTurn).filter(([, at]) => at > cutoff));
  state.lastRequestAt = Object.fromEntries(Object.entries(state.lastRequestAt).filter(([, at]) => at > cutoff));
  if (hasRedisStorage()) {
    await redisCommand(['SET', STATE_KEY, JSON.stringify(state)]);
    return;
  }
  globalStore.__elroySongRequests = state;
}

// ── pure helpers (unit-tested) ──────────────────────────────────────────────
const TRACK_LINK = /(?:open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/;

export function parseSpotifyTrackRef(query: string): string | null {
  return query.match(TRACK_LINK)?.[1] ?? null;
}

export function resolveRequesterTier(role: RequesterRole, followedAt: string | null, now = Date.now()): RequesterTier {
  if (role === 'mod' || role === 'vip' || role === 'sub') return role;
  if (!followedAt) return 'new';
  const followedMs = Date.parse(followedAt);
  return Number.isFinite(followedMs) && now - followedMs >= REGULAR_FOLLOW_MS ? 'regular' : 'new';
}

function formatDuration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

export function pendingFor(state: SongRequestState, login: string) {
  return state.queue.filter((req) => req.requestedBy === login).length;
}

export function fairQueue(state: SongRequestState): SongRequest[] {
  const pending = [...state.queue];
  const turns = new Map(Object.entries(state.lastTurn ?? {}));
  const ordered: SongRequest[] = [];
  const previous = preceding(state);
  let turn = Math.max(0, ...turns.values());
  while (pending.length) {
    const available = pending.filter(item => !isBlocked(state, item) && !recentlyPlayed(state, item) && !artistResting(previous, item));
    const pool = available.length ? available : pending;
    let index = pool.findIndex(item => item.id === state.priorityId);
    if (index < 0) index = pool.findIndex(item => item.golden);
    if (index < 0) {
      index = 0;
      for (let i = 1; i < pool.length; i++) {
        const a = pool[i]!, b = pool[index]!;
        const shuffle = (a.shuffle ?? Infinity) - (b.shuffle ?? Infinity);
        const diff = (turns.get(a.requestedBy) ?? 0) - (turns.get(b.requestedBy) ?? 0);
        if (diff < 0 || (diff === 0 && (shuffle || a.requestedAt - b.requestedAt) < 0)) index = i;
      }
    }
    const [next] = pending.splice(pending.indexOf(pool[index]), 1);
    previous.unshift(next);
    ordered.push(next!);
    turns.set(next!.requestedBy, ++turn);
  }
  return ordered;
}

export function formatQueueMessage(state: SongRequestState, max = 5, playback?: SpotifyNowPlayingSnapshot): string {
  const lines: string[] = [];
  if (state.pushed) lines.push(`Sent to Spotify: 🔒 ${state.pushed.name} — ${state.pushed.artists} (@${state.pushed.requestedByDisplay})`);
  state.queue.slice(0, max).forEach((req, index) => {
    lines.push(`Waiting ${index + 1}. ${req.name} — ${req.artists} (@${req.requestedByDisplay})`);
  });
  if (playback?.playing && playback.track) {
    const credit = state.playing && isSameTrack(state.playing, playback.track) ? ' (@' + state.playing.requestedByDisplay + ')' : '';
    lines.unshift('Playing: ' + playback.track.name + ' — ' + playback.track.artists.join(', ') + credit);
  } else if (!playback && state.playing) {
    lines.unshift('Playing: ' + state.playing.name + ' (@' + state.playing.requestedByDisplay + ')');
  }
  const status = state.enabled ? (state.held ? 'Requests ON · handoffs on hold' : 'Requests ON') : 'Requests OFF';
  if (!lines.length) return `🎵 ${status} · line is empty${state.enabled ? ' — !sr <song> to add one.' : '.'}`;
  const more = state.queue.length > max ? ` · +${state.queue.length - max} more` : '';
  let message = `🎵 ${status} · ${lines.join(' · ')}${more}`;
  if (message.length > 480) message = `${message.slice(0, 477)}…`;
  return message;
}

/**
 * Decide what to do on a now-playing poll. Pure: returns the next state, an optional track to hand
 * to Spotify, and chat lines.
 */
/** Same song? Spotify can play a relinked copy with a different id, so fall back to title + lead artist. */
export function isSameTrack(req: Pick<SongRequest, 'trackId' | 'name' | 'artists'>, current: { id: string; name: string; artists: string[] } | null | undefined) {
  if (!current) return false;
  return sameSong(req, { trackId: current.id, name: current.name, artists: current.artists.join(', ') });
}

export function planSongRequestTick(
  state: SongRequestState,
  snapshot: Pick<SpotifyNowPlayingSnapshot, 'playing' | 'track' | 'deviceId' | 'repeatState' | 'hasContext'>,
  now = Date.now(),
  line?: SpotifyLine | null,
  deferHandoff = false,
): { state: SongRequestState; push: SongRequest | null; messages: string[]; verifyPushed: boolean } {
  const next: SongRequestState = { ...state, queue: [...state.queue] };
  const messages: string[] = [];
  const current = snapshot.track;

  if (next.pinnedDevice && next.pinnedDevice !== snapshot.deviceId) return { state: next, push: null, messages, verifyPushed: false };

  if (next.pushed && isSameTrack(next.pushed, current)) {
    const { pushedAt: _pushedAt, fromTrackId: _from, fromEndsAt: _ends, ...req } = next.pushed;
    next.playing = req;
    next.pushed = null;
    messages.push(`🎶 Now playing @${req.requestedByDisplay}'s request: ${req.name} — ${req.artists}${req.dedication ? " · for @" + req.dedication : ""}`);
  } else if (next.playing && current && !isSameTrack(next.playing, current)) {
    next.playing = null;
  }

  // The song moved on but we never saw the request play (double skip, or it was skipped between
  // polls). Ask Spotify's queue whether it's still coming instead of stalling the line.
  const verifyPushed = Boolean(
    next.pushed && current && !isSameTrack(next.pushed, current) && (
      (next.pushed.fromTrackId && current.id !== next.pushed.fromTrackId)
      || now - next.pushed.pushedAt > STALE_PUSH_MS),
  );

  let push: SongRequest | null = null;
  // Only the song actually playing consumes a turn. A failed or removed handoff never does.
  const reservePlaylist = next.rotation !== false && next.playing && !emptyPlaybackLine(snapshot, line);
  if (deferHandoff || snapshot.repeatState !== 'off' || reservePlaylist || (next.pushRetryAt ?? 0) > now) return { state: next, push: null, messages, verifyPushed };
  // Stage the request as soon as the playlist turn starts, so Spotify's Next can play it.
  // Keep the intro separate: it should only appear shortly before the expected transition.
  if (next.enabled && !next.held && !next.pushed && next.queue.length && snapshot.playing &&
      current?.id && current.durationMs > 0 && current.progressMs != null && readyToSend(next, next.queue[0])) {
    push = next.queue.shift()!;
    next.pushed = { ...push, pushedAt: now, fromTrackId: current.id, fromEndsAt: now + current.durationMs - current.progressMs };
  }
  return { state: next, push, messages, verifyPushed };
}

// ── Spotify calls ────────────────────────────────────────────────────────────
type SpotifyApiTrack = {
  id?: string;
  uri?: string;
  name?: string;
  duration_ms?: number;
  is_playable?: boolean;
  explicit?: boolean;
  artists?: Array<{ name?: string }>;
  album?: { release_date?: string };
};

// ── matching ─────────────────────────────────────────────────────────────────
function normalizeForMatch(text: string) {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\s-\s.*$/, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "blind by korn", "korn - blind", "blind - korn" → title/artist hints. */
export function parseRequestQuery(query: string): { title: string; artist?: string } {
  const trimmed = query.trim().replace(/^["']|["']$/g, '');
  const by = trimmed.match(/^(.+?)\s+by\s+(.+)$/i);
  if (by) return { title: by[1]!.trim(), artist: by[2]!.trim() };
  const dash = trimmed.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dash) return { title: dash[2]!.trim(), artist: dash[1]!.trim() };
  return { title: trimmed };
}

const JUNK_VERSION = /\b(karaoke|instrumental|tribute|cover|8[- ]?bit|lullaby|made famous|originally performed|in the style of|backing track|piano version|music box)\b/i;
const ALT_VERSION = /\b(remix|live|acoustic|sped up|slowed|reverb|nightcore|demo|edit|version|remaster(ed)?|mix)\b/i;

type MatchCandidate = { name?: string; artists?: Array<{ name?: string }>; explicit?: boolean };

/** Score a search result against what the viewer typed. Higher is better. */
export function scoreTrackMatch(query: string, track: MatchCandidate, rank: number): number {
  const q = normalizeForMatch(query);
  const qWords = q.split(' ').filter(Boolean);
  const title = normalizeForMatch(track.name ?? '');
  const artists = (track.artists ?? []).map((a) => normalizeForMatch(a.name ?? '')).join(' ');
  // Coverage uses the full title (with "- Live", "(Remix)" etc.) so asked-for versions count.
  const fullTitle = (track.name ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const haystack = `${fullTitle} ${artists}`;
  const { title: wantTitle, artist: wantArtist } = parseRequestQuery(query);
  const wantTitleN = normalizeForMatch(wantTitle);

  let score = 0;
  // Every word they typed should be in the title or artist.
  const covered = qWords.filter((w) => haystack.split(' ').includes(w)).length;
  score += qWords.length ? (covered / qWords.length) * 60 : 0;
  // Exact title match beats "title appears somewhere".
  if (title === wantTitleN) score += 35;
  else if (wantArtist && title.includes(wantTitleN)) score += 15;
  else if (!wantArtist && q.includes(title) && title.length >= 3) score += 25;
  if (wantArtist && artists.includes(normalizeForMatch(wantArtist))) score += 30;
  // Prefer the real recording over karaoke/tribute versions, and originals over remixes —
  // unless that's what they asked for.
  if (JUNK_VERSION.test(track.name ?? '') && !JUNK_VERSION.test(query)) score -= 60;
  if (ALT_VERSION.test(track.name ?? '') && !ALT_VERSION.test(query)) score -= 12;
  if (track.explicit) score += 2; // originals are usually the explicit cut
  score -= rank * 1.5; // Spotify's own ranking breaks ties
  return score;
}

export function pickBestTrack<T extends MatchCandidate>(query: string, tracks: T[]): T | null {
  let best: T | null = null;
  let bestScore = -Infinity;
  tracks.forEach((track, rank) => {
    const score = scoreTrackMatch(query, track, rank);
    if (score > bestScore) { best = track; bestScore = score; }
  });
  return best;
}

async function searchTracks(q: string, market: boolean) {
  return spotifyUserFetch(`/search?q=${encodeURIComponent(q)}&type=track&limit=10${market ? '&market=from_token' : ''}`);
}

async function findTrack(query: string): Promise<SpotifyApiTrack | { choices: SpotifyApiTrack[] } | null | 'not_connected' | { status: number }> {
  if (/youtu(?:be\.com|\.be)\//i.test(query)) {
    const video = youtubeVideoId(query);
    const want = video && await readVideoSong(video);
    if (!want) return null;
    // Only search Spotify metadata. Never send the supplied URL to Spotify or play the video.
    for (const search of ['track:' + want.title + ' artist:' + want.artist, want.title + ' ' + want.artist]) {
      const response = await searchTracks(search, false).catch(() => null);
      if (!response?.ok) return null;
      const result = await response.json().catch(() => null) as { tracks?: { items?: SpotifyApiTrack[] } } | null;
      const match = result?.tracks?.items?.find(item => item?.id && item.uri && item.is_playable !== false && matchesVideo(want, item));
      if (match) return match;
    }
    return null;
  }
  const id = parseSpotifyTrackRef(query);
  if (id) {
    let res = await spotifyUserFetch(`/tracks/${id}`);
    if (!res) return 'not_connected';
    if (!res.ok && (res.status === 400 || res.status === 403)) res = await spotifyUserFetch(`/tracks/${id}?market=from_token`) ?? res;
    if (!res.ok) {
      console.warn('Spotify track lookup failed', res.status, await res.text().catch(() => ''));
      return { status: res.status };
    }
    return await res.json() as SpotifyApiTrack;
  }

  // "title by artist" gets a precise field search first; plain text as the fallback.
  const { title, artist } = parseRequestQuery(query);
  const searches = artist ? [`track:${title} artist:${artist}`, query] : [query];
  const found: SpotifyApiTrack[] = [];
  for (const q of searches) {
    let res = await searchTracks(q, false);
    if (!res) return 'not_connected';
    if (!res.ok && (res.status === 400 || res.status === 403)) res = await searchTracks(q, true) ?? res;
    if (!res.ok) {
      console.warn('Spotify track lookup failed', res.status, await res.text().catch(() => ''));
      if (found.length) break;
      return { status: res.status };
    }
    const data = await res.json() as { tracks?: { items?: SpotifyApiTrack[] } };
    found.push(...(data.tracks?.items ?? []));
    if (found.length >= 5) break;
  }
  const unique = found.filter((t, i) => t.id && found.findIndex((o) => o.id === t.id) === i);
  const ranked = unique.filter(track => track.is_playable !== false).map((track, index) => ({
    track, score: scoreTrackMatch(query, track, index),
  })).sort((a, b) => b.score - a.score);
  const first = ranked[0];
  if (!first) return null;
  const distinct = new Set<string>();
  const choices = ranked.filter(({ track, score }) => {
    const label = (track.name + ' ' + track.artists?.map(a => a.name).join(',')).toLowerCase();
    if (first.score - score > 12 || distinct.has(label)) return false;
    distinct.add(label);
    return true;
  }).slice(0, 3).map(row => row.track);
  return choices.length > 1 ? { choices } : first.track;
}

function spotifyErrorLine(status: number) {
  if (status === 404) return 'no active Spotify device — start playing music first.';
  if (status === 403) return 'Spotify blocked it — the account must be added under User Management in the Spotify developer app, have Premium for queueing, and be reconnected in /control.';
  if (status === 401) return 'Spotify link expired — reconnect it in /control.';
  return `Spotify error ${status}.`;
}

// ── actions ──────────────────────────────────────────────────────────────────
// The app serves both the overlay and worker. Serialize their read/modify/write operations.
export function withQueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = (globalStore.__elroyQueueWork ?? Promise.resolve()).then(operation);
  globalStore.__elroyQueueWork = result.then(() => {}, () => {});
  return result;
}

export function handleSongRequestAction(req: SongRequestAction) {
  return withQueue(async () => {
    const result = await applySongRequestAction(req);
    if (result.ok && !result.pickMenu && (req.action === 'request' || req.action === 'resume' ||
        req.action === 'replay' || (req.action === 'toggle' && req.enabled))) {
      const state = await loadState();
      if (state.direct && state.enabled && !state.held && state.queue.length && !state.pushed) {
        // Run under this lock, without waiting for the listener or reacquiring the same lock.
        await tickSongRequests(undefined, { deliver: false }).catch(() => {});
      }
    }
    return result;
  });
}

async function openingMessage(state: SongRequestState, fallback: string) {
  if (!await activeShowStart()) return '🎵 Settings saved. Requests and playback pause while offline.';
  const playback = await fetchSpotifyNowPlaying().catch(() => null);
  return playback && requestAvailability(state, playback) === 'open' ? SONG_REQUEST_INVITE : fallback;
}

export async function songWinner(show: number) {
  return winnerCard(await loadState(), show);
}

async function songInfo(state: SongRequestState, req: Extract<SongRequestAction, { action: 'info' }>, login: string) {
  const command = req.command;
  const reply = (text: string) => ({ ok: true, messages: [text.slice(0, 465)] });
  const show = await activeShowStart();
  if (command === 'favorites') return reply(await bookmarks(login, undefined, Number.isInteger(req.page) && req.page! > 0 ? req.page : 1));
  if (command === 'dj' || command === 'djs') return reply(djStats(state, login, command === 'djs'));
  if (command === 'songofthestream') {
    const card = winnerCard(state, show);
    return reply(card ? '🏆 Song of the Stream · @' + card.username + ' · ' + card.detail : 'No leading request yet. Vote with !keep once voting opens.');
  }
  const snapshot = show ? await fetchSpotifyNowPlaying().catch(() => null) : null;
  const playback = snapshot && (!state.pinnedDevice || snapshot.deviceId === state.pinnedDevice) ? snapshot : null;
  if (command === 'save') {
    if (!playback?.playing || !playback.track || !show) return reply('Use !save while music is playing on stream.');
    return reply(await bookmarks(login, { ...fromTrack(playback.track), at: Date.now(), show }));
  }
  if (command === 'lastsong' || command === 'recent') {
    const history = (state.history ?? []).slice(playback?.track?.id === state.history?.[0]?.trackId && playback?.playing ? 1 : 0);
    const songs = history.slice(0, command === 'recent' ? 4 : 1);
    return reply(songs.length ? 'Recently on stream · ' + songs.map(s => s.name.slice(0,55) + ' — ' + s.artists.slice(0,40)).join(' · ') : 'No earlier stream songs recorded yet.');
  }
  const line = playback?.playing ? await spotifyLine(playback, command === 'next') : null;
  if (state.direct && command === 'next') {
    const prefix = await videoActive() ? 'After YouTube' : state.held || !state.enabled ? 'On hold' : 'Requests next';
    return reply(prefix + ' · ' + (upcoming(state).slice(0,3).map(q => q.name.slice(0,45) + ' @' + q.requestedBy).join(' / ') || 'empty'));
  }
  if (command === 'next') {
    const spotify = line ? line.slice(0,3).map(item => item.name.slice(0,45)).join(' / ') || 'empty' : show ? 'unconfirmed' : 'offline';
    const rotation = playlistTurn(state, playback, line) && state.enabled && !state.held ? 'Playlist turn next · ' : '';
    return reply(rotation + 'Spotify next · ' + spotify + ' | Elroy waiting · ' + (state.queue.slice(0,3).map(item => item.name.slice(0,45) + ' @' + item.requestedBy).join(' / ') || 'empty'));
  }
  const items = upcoming(state).filter(item => item.requestedBy === login);
  const page = Number.isInteger(req.page) && req.page! > 0 ? req.page! : 1;
  const entries = items.slice((page - 1) * 4, page * 4).map(item =>
    (item === state.pushed ? '🔒' : '#' + (state.queue.indexOf(item) + 1)) + ' ' + item.name.slice(0,40) + ' (' + waitLabel(state, item, playback, line) + ')');
  return reply('@' + login + ' ' + (entries.join(' · ') || 'No pending songs here.') + (items.length > page * 4 ? ' · More with !mysongs ' + (page + 1) : ''));
}

async function applySongRequestAction(req: SongRequestAction): Promise<SongRequestResult> {
  if ((req.action === 'skip' || req.action === 'vote') && await videoActive()) {
    return { ok: false, messages: req.action === 'vote' ? [] : ['Spotify is on hold for a video. Use !vskip to vote.'] };
  }
  const login = req.username.trim().toLowerCase();
  const state = await loadState();
  if (req.action === 'info') return songInfo(state, req, login);
  if (req.action === 'manage') {
    if (!req.isMod) return { ok: false, messages: [] };
    const result = manageLineup(state, req.command);
    if (result.ok) {
      state.queue = fairQueue(state);
      await saveState(state);
    }
    return result;
  }
  if (req.action === 'vote') return castVote(state, req, login);
  if (req.action === 'status') {
    const show = await activeShowStart();
    const snapshot = show ? await fetchSpotifyNowPlaying().catch(() => null) : null;
    const parts = ['🎵 Requests ' + (state.enabled ? 'ON' : 'OFF')];
    if (state.timedBreak) parts.push('break: ' + formatDuration(state.timedBreak.until - Date.now()) + ' left');
    const ready = snapshot?.playing && snapshot.deviceId && (!state.pinnedDevice || snapshot.deviceId === state.pinnedDevice);
    const paused = !state.enabled || state.held;
    const line = show && ready && snapshot ? await spotifyLine(snapshot, true) : null;
    const video = await videoActive();
    parts.push(state.direct ? 'request priority' : state.rotation === false ? 'rotation OFF' : 'rotation ON');
    if (ready && snapshot) {
      parts.push('repeat ' + (snapshot.repeatState ?? 'unknown'));
      if (snapshot.shuffle != null) parts.push(snapshot.smartShuffle ? 'smart shuffle ON' : 'shuffle ' + (snapshot.shuffle ? 'ON' : 'OFF'));
    }
    if (!show) parts.push('offline pause');
    else if (video) parts.push('waiting for YouTube');
    else if (paused) parts.push('handoffs paused');
    else if (snapshot && standbyTrack(state, snapshot, show) && (!state.pinnedDevice || snapshot.deviceId === state.pinnedDevice)) parts.push('standby · waiting for a request');
    else if (!ready) parts.push(state.pinnedDevice ? 'waiting for pinned device' : 'waiting for Spotify');
    else if (snapshot?.repeatState !== 'off') parts.push('waiting for repeat off');
    else if (playlistTurn(state, snapshot, line)) parts.push('playlist turn next');
    else if (emptyPlaybackLine(snapshot, line) && !state.queue.length && !state.pushed) parts.push('nothing queued next');
    else if ((state.pushRetryAt ?? 0) > Date.now()) parts.push('handoffs retrying');
    else parts.push('handoffs ON');
    if (snapshot && protectedNow(state, snapshot)) parts.push('track protected');
    const voting = snapshot && voteWindow(state, snapshot, show);
    parts.push(voting === 'open' ? 'request voting ON' : voting === 'grace' ? 'request voting at 0:30' : 'request voting OFF', state.queue.length + ' waiting');
    if (state.theme) parts.push('theme ' + state.theme);
    if (state.maxMinutes) parts.push(state.maxMinutes + ' min max');
    if (state.limit) parts.push(state.limit + ' per viewer');
    if (state.saved?.length) parts.push(state.saved.length + ' saved');
    if (show && ready && snapshot && !state.direct) {
      parts.push(!line || state.syncHold ? 'Spotify sync pending' : 'Spotify next ' + (line[0]?.name ?? 'empty'));
    }
    if (state.pushed) parts.push((state.syncHold ? 'checking ' : 'sent to Spotify: ') + state.pushed.name);
    if (state.queue[0] && !readyToSend(state, state.queue[0])) parts.push('waiting on song or artist cooldown');
    return { ok: true, messages: [parts.join(' · ')] };
  }
  if (req.action === 'break') {
    if (!req.isMod) return { ok: false, messages: [] };
    if (!Number.isInteger(req.minutes) || req.minutes < 1 || req.minutes > 180) {
      return { ok: false, messages: ['Type !sr break 15 for a 15-minute break (1–180 minutes).'] };
    }
    state.timedBreak = {
      until: Date.now() + req.minutes * 60_000,
      enabled: state.timedBreak?.enabled ?? state.enabled,
      held: state.timedBreak?.held ?? Boolean(state.held),
    };
    state.enabled = false;
    state.held = true;
    delete state.vote;
    await saveState(state);
    return { ok: true, messages: ['🎵 Requests, handoffs and voting paused for ' + req.minutes + ' min. Previous settings return automatically.'] };
  }

  if (req.action === 'standby' || req.action === 'protect' || req.action === 'pin' || req.action === 'unpin' || req.action === 'hold' || req.action === 'resume' || req.action === 'replay') {
    const host = (process.env.NEXT_PUBLIC_TWITCH_CHANNEL || '').trim().replace(/^#/, '').toLowerCase();
    if (!host || login !== host) return { ok: false, messages: [] };
    const wasHeld = state.held;
    let message: string;
    if (req.action === 'standby') {
      if (req.target === 'off') {
        delete state.standbyId;
        message = 'Standby recovery off. Paused Spotify playback stays paused.';
      } else {
        const id = parseSpotifyTrackRef(req.target);
        if (!id) return { ok: false, messages: ['Use !sr standby <Spotify track link> or !sr standby off.'] };
        if (upcoming(state).some(item => item.trackId === id) || state.saved?.some(item => item.trackId === id)) {
          return { ok: false, messages: ['That track is already in the request line.'] };
        }
        state.standbyId = id;
        message = 'Standby recovery on for the selected track or a finished request reset to 0:00.';
      }
      delete state.standbyRetryAt;
      delete state.endingRequest;
    } else if (req.action === 'protect') {
      const snapshot = await fetchSpotifyNowPlaying(true);
      if (!snapshot.playing || !snapshot.track?.id || !snapshot.deviceId || (state.pinnedDevice && state.pinnedDevice !== snapshot.deviceId)) {
        return { ok: false, messages: ['Play a song on your stream device before using !sr protect.'] };
      }
      state.protectedTrack = { id: snapshot.track.id, deviceId: snapshot.deviceId };
      delete state.vote;
      message = '🛡️ Skip votes paused for ' + snapshot.track.name + ' until the song changes.';
    } else if (req.action === 'pin') {
      const device = (await fetchSpotifyNowPlaying()).deviceId;
      if (!device) return { ok: false, messages: ['Play a track on your stream device, then type !sr pin.'] };
      state.pinnedDevice = device;
      message = 'Requests pinned to the current Spotify device. Handoffs wait if playback moves elsewhere.';
    } else if (req.action === 'unpin') {
      delete state.pinnedDevice;
      message = 'Device pin removed.';
    } else if (req.action === 'replay') {
      if (!state.missed) return { ok: false, messages: ['No missed request to replay.'] };
      const missed = state.missed;
      if (upcoming(state).some(item => sameSong(item, missed)) || (state.playing && sameSong(state.playing, missed)) || isBlocked(state, missed)) {
        return { ok: false, messages: ['That song is already in line or playing.'] };
      }
      delete missed.introduced;
      delete missed.queuedByElroy;
      state.queue.unshift(missed);
      state.priorityId = missed.id;
      delete state.missed;
      message = 'Back at the front of Elroy’s line: ' + missed.name + (state.held ? '. Handoffs are still on hold.' : '.');
    } else {
      if (!state.enabled) return { ok: false, messages: ['Song requests are OFF. Type !sr on to reopen requests, playback and voting.'] };
      state.held = req.action === 'hold';
      if (state.held) delete state.vote;
      message = state.held ? 'Song handoffs paused. Elroy will hold pending requests until !sr resume.' : 'Song handoffs resumed.';
      if (state.held && state.pushed) message += ' Already sent to Spotify: ' + state.pushed.name + '.';
    }
    await saveState(state);
    if (req.action === 'resume' && wasHeld) message = await openingMessage(state, message);
    return { ok: true, messages: [message] };
  }

  if (req.action === 'list') {
    if (!await activeShowStart()) return { ok: true, messages: ['Offline pause · ' + state.queue.length + ' waiting.'] };
    const snapshot = await fetchSpotifyNowPlaying();
    if (state.pinnedDevice && state.pinnedDevice !== snapshot.deviceId) return { ok: true, messages: ['Stream device inactive · ' + state.queue.length + ' waiting.'] };
    const line = snapshot.playing && !state.direct ? await spotifyLine(snapshot) : null;
    const next = await videoActive() ? 'Waiting for YouTube · ' : !state.direct && line?.[0] ? 'Spotify next · ' + line[0].name.slice(0, 45) + ' | ' : '';
    return { ok: true, messages: [(next + formatQueueMessage(state, 5, snapshot)).slice(0, 470)] };
  }

  if (req.action === 'toggle') {
    if (!req.isMod || typeof req.enabled !== 'boolean') return { ok: false, messages: [] };
    if (req.enabled && state.enabled && !state.held && !state.protectedTrack) return { ok: true, messages: ['🎵 Song requests are already ON.'] };
    delete state.timedBreak;
    delete state.protectedTrack;
    state.enabled = req.enabled;
    state.held = !req.enabled;
    delete state.vote;
    await saveState(state);
    const message = req.enabled
      ? await openingMessage(state, '🎵 Song requests, handoffs and voting are ON.')
      : '🎵 Song requests, handoffs and voting are OFF. Waiting songs saved.' +
        (state.pushed ? ' Already sent to Spotify: ' + state.pushed.name + '.' : '');
    return { ok: true, messages: [message] };
  }

  if (req.action === 'clear') {
    if (!req.isMod) return { ok: false, messages: [] };
    const count = state.queue.length;
    state.queue = [];
    delete state.missed;
    await saveState(state);
    return { ok: true, messages: [`🧹 Cleared ${count} request${count === 1 ? '' : 's'}.`] };
  }

  if (req.action === 'skip') {
    if (!req.isMod) return { ok: false, messages: [] };
    if (Date.now() - (state.lastSkipAt ?? 0) < SKIP_DEBOUNCE_MS) {
      return { ok: false, messages: [`@${req.username} already skipped — give it a sec.`] };
    }
    const show = await activeShowStart();
    if (!show || !await stillLive(show)) return { ok: false, messages: ['Skip paused while offline.'] };
    const playback = await fetchSpotifyNowPlaying(true);
    if (!playback.playing || !playback.deviceId || (state.pinnedDevice && playback.deviceId !== state.pinnedDevice)) {
      return { ok: false, messages: ['Skip held: the stream device is not active.'] };
    }
    invalidateLine();
    state.lastSkipAt = Date.now();
    delete state.vote;
    await saveState(state);
    const res = await spotifyUserFetch('/me/player/next?device_id=' + encodeURIComponent(playback.deviceId), { method: 'POST' });
    if (!res) return { ok: false, messages: [`@${req.username} Spotify isn't connected.`] };
    if (!res.ok) return { ok: false, messages: [`@${req.username} skip failed — ${spotifyErrorLine(res.status)}`] };
    return { ok: true, messages: ['⏭️ Skipped.'] };
  }

  if (req.action === 'remove') {
    if (!req.isMod) return { ok: false, messages: [] };
    const target = req.target.trim().replace(/^@/, '').toLowerCase();
    if (!target) return { ok: false, messages: [`@${req.username} use !srremove <number> or !srremove @user`] };
    const position = Number.parseInt(target, 10);
    if (Number.isFinite(position) && String(position) === target) {
      const removed = state.queue.splice(position - 1, 1)[0];
      if (!removed) return { ok: false, messages: [`@${req.username} there's no #${position} in line (see !queue).`] };
      await saveState(state);
      return { ok: true, messages: [`🗑️ Removed ${removed.name} — ${removed.artists} (@${removed.requestedByDisplay}).`] };
    }
    const before = state.queue.length;
    state.queue = state.queue.filter((item) => item.requestedBy !== target);
    const removed = before - state.queue.length;
    const lockedNote = state.pushed?.requestedBy === target ? ' Their next song is already locked in — !skip it when it plays.' : '';
    if (!removed) return { ok: false, messages: [`@${req.username} @${target} has nothing waiting.${lockedNote}`] };
    await saveState(state);
    return { ok: true, messages: [`🗑️ Removed ${removed} request${removed === 1 ? '' : 's'} from @${target}.${lockedNote}`] };
  }

  if (req.action === 'wrongsong') {
    const latest = state.queue.filter(item => item.requestedBy === login).sort((a,b) => b.requestedAt - a.requestedAt)[0];
    const index = state.queue.indexOf(latest);
    if (index < 0) {
      const locked = state.pushed?.requestedBy === login ? ' Your song is already locked in Spotify.' : '';
      return { ok: false, messages: [`@${req.displayName || req.username} you have nothing waiting.${locked}`] };
    }
    const [removed] = state.queue.splice(index, 1);
    if ((state.lastRequestAt[login] ?? 0) <= removed.requestedAt) delete state.lastRequestAt[login];
    if (removed.golden && removed.requestedAt >= (state.goldenShow ?? Infinity)) delete state.goldenShow;
    await saveState(state);
    return { ok: true, messages: [`↩️ @${removed.requestedByDisplay} removed ${removed.name}. Try the corrected request now.`] };
  }

  // ── request ──
  const display = req.displayName?.trim() || req.username;
  let query = req.query.trim();
  const dedicate = query.match(/^dedicate\s+@([a-z0-9_]{1,25})\s+(.+)$/i);
  if (/^dedicate(?:\s|$)/i.test(query) && (!dedicate || isOffensiveUsername(dedicate[1]))) {
    return { ok: false, messages: ['Use !sr dedicate @username song by artist.'] };
  }
  if (dedicate) query = dedicate[2].trim();
  const show = await activeShowStart();
  if (!show) return { ok: false, messages: ['🎵 Requests pause while offline. Waiting songs are saved.'] };
  if (!query) {
    return { ok: false, messages: [state.enabled
      ? `🎵 Song requests are ON — @${display} use !sr <song name> or a Spotify track link.`
      : `🎵 Song requests are OFF right now (${state.queue.length} still in line).`] };
  }
  if (!state.enabled) return { ok: false, messages: [`@${display} song requests are off right now.`] };
  if (state.queue.length >= MAX_QUEUE && req.role !== 'mod') {
    return { ok: false, messages: [`@${display} the request line is full (${MAX_QUEUE}) — try again in a bit.`] };
  }

  const follow = req.role === 'viewer' ? await getFollowInfo(login).catch(() => null) : null;
  const tier = resolveRequesterTier(req.role, follow?.followed_at ?? null);
  const limits = { ...TIER_LIMITS[tier], ...(state.limit ? { maxPending: state.limit, label: 'stream' } : {}) };

  if (pendingFor(state, login) >= limits.maxPending) {
    return { ok: false, messages: [`@${display} you've got ${limits.maxPending} song${limits.maxPending === 1 ? '' : 's'} waiting already (${limits.label} limit) — let one play first.`] };
  }
  const waitMs = limits.cooldownMs - (Date.now() - (state.lastRequestAt[login] ?? 0));
  if (waitMs > 0) {
    const hint = tier === 'new' ? ' Follow the channel to request more often.' : '';
    return { ok: false, messages: [`@${display} next request in ${formatDuration(waitMs)}.${hint}`] };
  }

  const pick = query.match(/^pick\s+([1-3])$/i);
  const pending = Object.prototype.hasOwnProperty.call(state.choices ?? {}, login) ? state.choices?.[login] : undefined;
  if (pick && (!pending || pending.expires <= Date.now() || !pending.tracks[Number(pick[1]) - 1])) {
    return { ok: false, messages: ['@' + display + ' no current match for that choice. Send !sr with the title and artist again.'] };
  }
  const dedication = dedicate?.[1] ?? (pick ? pending?.dedication : undefined);
  const track = pick && pending ? pending.tracks[Number(pick[1]) - 1] : await findTrack(query);
  if (track && typeof track === 'object' && 'choices' in track) {
    const expires = Date.now() + 120_000;
    state.choices = { ...state.choices, [login]: { expires, tracks: track.choices, dedication } };
    await saveState(state);
    const labels = track.choices.map((t, i) => (i + 1) + '. ' + t.name?.slice(0, 48) + ' — ' + t.artists?.[0]?.name?.slice(0, 32));
    const options = labels.length === 2 ? '1 or 2' : '1, 2 or 3';
    // A running OBS source can still be on the previous client during a live deploy.
    const hint = req.numberReplies ? 'Reply with ' + options + ' within 2 min. !sr pick 1 also works.'
      : 'Type !sr pick 1, replacing 1 with your choice (2 min).';
    return { ok: true, pickMenu: { expires, count: labels.length },
      messages: ['@' + display + ' which recording? ' + labels.join(' · ') + '. ' + hint] };
  }
  if (track === 'not_connected') return { ok: false, messages: [`@${display} Spotify isn't connected — the streamer can link it in /control.`] };
  if (track && 'status' in track) return { ok: false, messages: [`@${display} Spotify said no — ${spotifyErrorLine(track.status)}`] };
  if (!track && /youtu(?:be\.com|\.be)\//i.test(query)) {
    return { ok: false, messages: ['@' + display + ' I couldn’t confirm that YouTube song on Spotify. Try !sr song title by artist or !sr followed by a Spotify track link.'] };
  }
  if (!track?.id || !track.uri || !track.name) return { ok: false, messages: [`@${display} couldn't find that on Spotify.`] };
  if (track.is_playable === false) return { ok: false, messages: [`@${display} that track isn't playable here.`] };
  const max = state.maxMinutes ? state.maxMinutes * 60_000 : MAX_DURATION_MS;
  if ((track.duration_ms ?? 0) > max && (state.maxMinutes || req.role !== 'mod')) {
    return { ok: false, messages: ['@' + display + ' that song exceeds the ' + max / 60000 + ' minute limit.'] };
  }
  const artists = (track.artists ?? []).map((artist) => artist.name).filter(Boolean).join(', ') || 'Unknown artist';
  const candidate = { name: track.name, trackId: track.id, artists };
  const reject = (why: string) => ({ ok: false, messages: ['@' + display + ' ' + why] });
  if (isBlocked(state, candidate)) return reject('that song or artist is blocked.');
  if (upcoming(state).some(item => sameSong(item, candidate))) return reject('that song is already in line.');
  if (recentlyPlayed(state, candidate)) return reject('that song played in the last 60 minutes.');
  if (state.theme === '90s' && !track.album?.release_date?.startsWith('199')) return reject('90s night! Pick a 1990–1999 release.');
  if (state.theme === 'rnb') {
    const search = await searchTracks('genre:"r&b" track:' + track.name + ' artist:' + artists.split(', ')[0], false).catch(() => null);
    const results = search?.ok ? (await search.json()).tracks?.items as SpotifyApiTrack[] : [];
    if (!results?.some(item => item.id === track.id || sameSong(candidate, { trackId: item.id ?? '', name: item.name ?? '', artists: item.artists?.[0]?.name ?? '' })))
      return reject('R&B night! Spotify couldn’t confirm that match. Try another R&B track.');
  }
  const snapshot = await fetchSpotifyNowPlaying().catch(() => null);
  const playback = snapshot && (!state.pinnedDevice || snapshot.deviceId === state.pinnedDevice) ? snapshot : null;
  if (playback?.track && isSameTrack(candidate, playback.track)) return reject('that song is already playing.');
  const line = playback?.playing ? await spotifyLine(playback, true) : null;
  if (line?.some(item => sameSong(candidate, item))) return reject('that song is already coming up in Spotify.');
  if (await activeShowStart() !== show) return reject('requests paused while offline.');
  const golden = state.goldenShow !== show && await goldenEligible(login, show);
  if (golden) state.goldenShow = show;
  if (playback?.playing && playback.track) notePlay(state, playback.track, show);
  state.queue.push({
    dedication, golden,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    trackId: track.id,
    uri: track.uri,
    name: track.name,
    artists,
    durationMs: track.duration_ms ?? 0,
    releaseYear: track.album?.release_date?.slice(0, 4) || undefined,
    requestedBy: login,
    requestedByDisplay: display,
    requestedAt: Date.now(),
  });
  if (state.choices) delete state.choices[login];
  const added = state.queue[state.queue.length - 1]!;
  state.queue = fairQueue(state);
  state.lastRequestAt = { ...state.lastRequestAt, [login]: added.requestedAt };
  await saveState(state);
  const position = state.queue.indexOf(added) + 1;
  const prefix = golden ? '🌟 Golden priority! ' : '🎶 ';
  const to = dedication ? ' for @' + dedication : '';
  return { ok: true, messages: [prefix + '@' + display + ' added ' + track.name + ' — ' + artists + to + ' (#' + position + ', ' +
    (await videoActive() ? 'after YouTube' : waitLabel(state, added, playback, line)) +
    (state.direct && !state.held && position === 1 && !state.pushed ? ').' : '). Use !wrongsong before it locks.')] };
}

export function requestAvailability(state: SongRequestState, snapshot: SpotifyNowPlayingSnapshot) {
  if (!state.enabled) return 'off';
  if (state.queue.length >= MAX_QUEUE) return 'full';
  if (snapshot.repeatState !== 'off' || state.held || (state.pushRetryAt ?? 0) > Date.now() || !snapshot.connected || !snapshot.playing
    || !snapshot.track || !snapshot.deviceId || (state.pinnedDevice && state.pinnedDevice !== snapshot.deviceId)) return 'waiting';
  return 'open';
}

function protectedNow(state: SongRequestState, snapshot: SpotifyNowPlayingSnapshot) {
  const track = state.protectedTrack;
  return Boolean(track && track.id === snapshot.track?.id && track.deviceId === snapshot.deviceId);
}

function voteWindow(state: SongRequestState, snapshot: SpotifyNowPlayingSnapshot, show: number | null) {
  const track = snapshot.track;
  const song = state.playing;
  // Title/artist matching is useful for credit, but cannot authorize skipping a playlist track.
  if (!show || song?.queuedByElroy?.show !== show || song.queuedByElroy.deviceId !== snapshot.deviceId ||
      !track?.id || song.trackId !== track.id || !snapshot.connected || !snapshot.playing || !snapshot.deviceId ||
      !state.enabled || state.held || protectedNow(state, snapshot) ||
      (state.pinnedDevice && state.pinnedDevice !== snapshot.deviceId) ||
      track.progressMs == null || track.durationMs <= 36000 || track.durationMs - track.progressMs <= 6000 ||
      Date.now() - (state.lastSkipAt ?? 0) < SKIP_DEBOUNCE_MS) return 'closed';
  if (state.vote?.closed && state.vote.requestId === song.id) return 'closed';
  return track.progressMs < 30000 ? 'grace' : 'open';
}

function samePlay(vote: Pick<SongVote, 'trackId' | 'deviceId' | 'startedAt'>, snapshot: SpotifyNowPlayingSnapshot) {
  return snapshot.track?.id === vote.trackId && snapshot.deviceId === vote.deviceId
    && Math.abs(Date.now() - (snapshot.track.progressMs ?? 0) - vote.startedAt) < 10_000;
}

function tally(vote?: SongVote): VoteCount {
  const choices = Object.values(vote?.choices ?? {});
  const skip = choices.filter(choice => choice === 'sucks').length;
  return { skip, keep: choices.length - skip };
}

async function castVote(state: SongRequestState, req: Extract<SongRequestAction, { action: 'vote' }>, login: string): Promise<SongRequestResult> {
  const ignored = { ok: false, messages: [] };
  if (!/^[a-z0-9_]{1,25}$/.test(login) || !['sucks', 'keep'].includes(req.choice)) return ignored;
  const show = await activeShowStart();
  if (!show) return ignored;
  const snapshot = await fetchSpotifyNowPlaying();
  const song = state.playing;
  if (!song || voteWindow(state, snapshot, show) !== 'open' || !samePlay(req, snapshot)) return ignored;
  if (!state.vote || state.vote.show !== show || state.vote.requestId !== song.id || !samePlay(state.vote, snapshot)) {
    state.vote = { show, requestId: song.id, trackId: req.trackId, deviceId: req.deviceId, startedAt: req.startedAt, choices: {} };
  }
  const vote = state.vote;
  if (vote.closed) return ignored;
  if (vote.choices[login] === req.choice) return { ok: true, messages: [], votes: tally(vote) };
  const choices = { ...vote.choices, [login]: req.choice };
  const votes = tally({ ...vote, choices });
  const commitVote = () => {
    vote.choices = choices;
    rateSong(state, song, vote.show, login, req.choice);
  };
  if (votes.skip < 3 || votes.skip < 2 * votes.keep) {
    commitVote();
    await saveState(state);
    return { ok: true, messages: [], votes };
  }
  // A cached poll can still describe the previous song. Recheck immediately before advancing.
  if (!await stillLive(show)) return ignored;
  const fresh = await fetchSpotifyNowPlaying(true);
  if (voteWindow(state, fresh, show) !== 'open' || !samePlay(vote, fresh) || await activeShowStart() !== show) return ignored;
  commitVote();
  invalidateLine();
  vote.closed = true;
  state.lastSkipAt = Date.now();
  await saveState(state);
  const res = await spotifyUserFetch('/me/player/next?device_id=' + encodeURIComponent(vote.deviceId), { method: 'POST' });
  if (!res?.ok) return { ok: false, messages: ['The vote passed, but Spotify couldn’t skip that track.'] };
  return { ok: true, messages: ['⏭ Chat voted to skip ' + fresh.track!.name + ' (' + votes.skip + ' skip, ' + votes.keep + ' keep).'] };
}

export async function songRequestStatus(snapshot: SpotifyNowPlayingSnapshot) {
  const state = await loadState();
  const show = await activeShowStart();
  const voting = voteWindow(state, snapshot, show);
  const ballot = state.vote && state.vote.show === show && state.vote.requestId === state.playing?.id && samePlay(state.vote, snapshot) ? state.vote : undefined;
  const votes = voting === 'open' ? tally(ballot) : undefined;
  const startedAt = votes ? Date.now() - (snapshot.track?.progressMs ?? 0) : undefined;
  const active = show && snapshot.playing && snapshot.track && (!state.pinnedDevice || snapshot.deviceId === state.pinnedDevice);
  const preview = active && state.enabled && !state.held && snapshot.track &&
    (snapshot.track.progressMs ?? Infinity) < 15000;
  const line = active && state.enabled && (preview || state.queue.length || state.pushed) ? await spotifyLine(snapshot) : null;
  const availability = state.enabled && (!show || state.syncHold || await videoActive()) ? 'waiting' : requestAvailability(state, snapshot);
  return { requestsOn: Boolean(show && state.enabled), availability, votes, startedAt, protectedTrack: protectedNow(state, snapshot),
    playlistNext: Boolean(active && state.enabled && !state.held && state.queue.length && playlistTurn(state, snapshot, line)),
    repeatPending: Boolean(active && state.enabled && !state.held && snapshot.repeatState !== 'off'),
    theme: state.theme, dedication: active ? state.playing?.dedication : undefined,
    preview: preview ? upcoming(state).slice(0, 3).map(song => song.name.slice(0, 27)) : undefined,
    spotifyNext: preview && !state.direct ? line?.[0]?.name.slice(0, 48) : undefined,
    grace: voting === 'grace',
  };
}

export function advanceSongRequests(snapshot?: SpotifyNowPlayingSnapshot, opts: { deliver?: boolean } = { deliver: true }) {
  return withQueue(() => tickSongRequests(snapshot, opts));
}

function standbyTrack(state: SongRequestState, now: SpotifyNowPlayingSnapshot, show: number | null) {
  if (!state.standbyId || !show) return;
  if (atStandby(now, state.standbyId)) return state.standbyId;
  const ending = state.endingRequest;
  if (ending && ending.show === show && ending.deviceId === now.deviceId && ending.requestId === state.playing?.id &&
      Date.now() >= ending.due && atStandby(now, state.playing.trackId)) return state.playing.trackId;
}

async function recoverStandby(state: SongRequestState, now: SpotifyNowPlayingSnapshot, show: number) {
  const id = standbyTrack(state, now, show);
  const candidate = state.queue[0];
  if (!state.enabled || state.held || !id || !now.deviceId ||
      state.pushed || !candidate || !readyToSend(state, candidate) || (state.pushRetryAt ?? 0) > Date.now() ||
      (state.standbyRetryAt ?? 0) > Date.now()) return;
  // Persist a delay before the write so a timeout or app restart cannot cause a rapid replay.
  state.standbyRetryAt = Date.now() + 60000;
  await saveState(state);
  const res = await startFromStandby(show, now, id, candidate.uri);
  if (res?.ok) {
    state.queue.shift();
    state.pushed = { ...candidate, pushedAt: Date.now(), introduced: true, queuedByElroy: { show, deviceId: now.deviceId } };
    state.playing = null;
    delete state.endingRequest;
    delete state.vote;
    delete state.missingSince;
    delete state.syncHold;
    delete state.standbyRetryAt;
    if (state.priorityId === candidate.id) delete state.priorityId;
    state.lastTurn = { ...state.lastTurn, [candidate.requestedBy]: Date.now() };
    state.queue = fairQueue(state);
  } else if (res?.status === 429) {
    state.standbyRetryAt = Date.now() + Math.max(60, Number(res.headers.get('Retry-After')) || 0) * 1000;
  }
  await saveState(state);
}

// A request starts with a single device-bound play, never a queue write followed by a blind skip.
async function playFirstRequest(state: SongRequestState, snapshot: SpotifyNowPlayingSnapshot, show: number, released: boolean) {
  const song = state.queue[0];
  if (!song || !readyToSend(state, song) || (state.pushRetryAt ?? 0) > Date.now() ||
      !/^spotify:track:[a-zA-Z0-9]{22}$/.test(song.uri) || (state.pinnedDevice && snapshot.deviceId && state.pinnedDevice !== snapshot.deviceId)) return false;
  // A host pause for conversation must never look like a natural stop.
  const idle = (p: SpotifyNowPlayingSnapshot) => !p.track || p.track.progressMs === 0 ||
    (p.track.progressMs != null && p.track.progressMs >= p.track.durationMs - 1000);
  if (!snapshot.playing && !idle(snapshot) && !released) return false;
  if (!await stillLive(show)) return true;
  const fresh = await fetchSpotifyNowPlaying(true);
  // Discard the entire stale poll, including its history and vote updates.
  if (!fresh.connected || fresh.reason || fresh.deviceId !== snapshot.deviceId || fresh.playing !== snapshot.playing ||
      fresh.track?.id !== snapshot.track?.id || (fresh.playing && fresh.repeatState !== 'off') ||
      (!fresh.playing && !idle(fresh) && (!released || fresh.track?.progressMs !== snapshot.track?.progressMs)) ||
      songInProgress(state, fresh, show)) return true;
  let device = fresh.deviceId;
  if (!device && !fresh.track && !fresh.playing) {
    const res = await spotifyUserFetch('/me/player/devices').catch(() => null);
    const devices = res?.ok ? (await res.json()).devices as {id:string;is_active:boolean;is_restricted:boolean;type:string}[] : [];
    device = devices?.find(d => !d.is_restricted && (state.pinnedDevice ? d.id === state.pinnedDevice :
      d.is_active && d.type?.toLowerCase() === 'computer'))?.id;
    if (!device) {
      state.pushRetryAt = Date.now() + 15000;
      await saveState(state);
      return true;
    }
  }
  if (!device || (state.pinnedDevice && device !== state.pinnedDevice) || await activeShowStart() !== show || await videoActive()) return false;
  // Save intent before writing. Stale polls, retries and restarts cannot restart the song.
  state.queue.shift();
  state.pushed = { ...song, pushedAt: Date.now(), direct: true, queuedByElroy: { show, deviceId: device } };
  state.playing = null;
  delete state.endingRequest;
  delete state.vote;
  delete state.standbyRetryAt;
  delete state.syncHold;
  await saveState(state);
  invalidateLine();
  const res = await spotifyUserFetch('/me/player/play?device_id=' + encodeURIComponent(device), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uris: [song.uri] }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (res?.ok) {
    state.lastTurn = { ...state.lastTurn, [song.requestedBy]: Date.now() };
    if (state.priorityId === song.id) delete state.priorityId;
    delete state.pushRetryAt;
    state.queue = fairQueue(state);
  } else if (res && res.status >= 400 && res.status < 500 && res.status !== 408) {
    state.pushed = null;
    state.queue.unshift(song);
    state.pushRetryAt = Date.now() + Math.max(15000, (Number(res.headers.get('Retry-After')) || 0) * 1000);
    if (state.lastPushErrorId !== song.id) {
      state.lastPushErrorId = song.id;
      state.outbox = { messages: ['Couldn’t start ' + song.name + ' · ' + spotifyErrorLine(res.status)], intro: null };
    }
  }
  await saveState(state);
  return true;
}

async function tickSongRequests(
  snapshot?: SpotifyNowPlayingSnapshot,
  opts: { deliver?: boolean } = { deliver: true },
): Promise<{
  messages: string[];
  requestedBy: string | null;
  /** A confirmed request is next in Spotify and the current track is nearly over. */
  intro: SongRequest | null;
}> {
  const state = await loadState();
  const idle = { messages: [], requestedBy: null, intro: null };
  const show = await activeShowStart();
  if (!show) return idle;
  const now = snapshot ?? await fetchSpotifyNowPlaying();
  const video = await videoTurn(now, show);
  if (video.active) return idle;
  // Direct play may have timed out before Spotify accepted it, even on an idle device.
  // Never replay the uncertain write automatically or leave the rest of the queue locked.
  if (state.pushed?.direct && now.connected && !now.reason && Date.now() - state.pushed.pushedAt > 20000 &&
      (!now.deviceId || now.deviceId === state.pushed.queuedByElroy?.deviceId) &&
      (!now.playing || !isSameTrack(state.pushed, now.track))) {
    state.missed = state.pushed;
    state.pushed = null;
    delete state.syncHold;
    state.outbox = { messages: ['Spotify didn’t confirm the song start. Host can restore it with !sr replay.'], intro: null };
    await saveState(state);
  }
  if (!now.playing && opts.deliver && state.outbox?.messages.length) {
    const messages = state.outbox.messages;
    delete state.outbox;
    await saveState(state);
    return { ...idle, messages };
  }
  const direct = state.direct && state.enabled && !state.held;
  if (direct && !video.waiting && now.connected && !now.reason && state.queue.length && !state.pushed &&
      !songInProgress(state, now, show) && (!now.playing || now.repeatState === 'off')) {
    if (await playFirstRequest(state, now, show, video.released)) return idle;
  }
  if (!now.connected || !now.deviceId || !now.track || (state.pinnedDevice && state.pinnedDevice !== now.deviceId)) return idle;
  if (!now.playing) {
    if (state.endingRequest && (now.track.progressMs !== 0 || now.track.id !== state.playing?.trackId ||
        now.deviceId !== state.endingRequest.deviceId || now.hasContext !== false)) {
      delete state.endingRequest;
      await saveState(state);
    }
    if (!direct && !video.waiting) await recoverStandby(state, now, show);
    return idle;
  }
  const changedShow = state.show !== show;
  if (changedShow) {
    state.show = show;
    delete state.outbox;
    delete state.vote;
    delete state.ratings;
    delete state.missingSince;
    delete state.syncHold;
    state.playing = null;
    delete state.endingRequest;
  }
  const changedSong = notePlay(state, now.track, show);
  if (state.protectedTrack && now.deviceId === state.protectedTrack.deviceId && now.track.id !== state.protectedTrack.id) {
    delete state.protectedTrack;
  }
  let repeatChanged = false;
  if (now.repeatState === 'off' && state.repeatRetry) {
    delete state.repeatRetry;
    repeatChanged = true;
  } else if (state.enabled && !state.held && (now.repeatState === 'track' || now.repeatState === 'context') &&
      (state.repeatRetry?.device !== now.deviceId || Date.now() >= state.repeatRetry.at)) {
    const delay = await clearStreamRepeat(show, now.deviceId).catch(() => 60000);
    state.repeatRetry = { device: now.deviceId, at: Date.now() + delay };
    repeatChanged = true;
  }
  if (!state.queue.length && !state.pushed && !state.playing && !state.outbox) {
    if (changedShow || changedSong || repeatChanged) await saveState(state);
    return idle;
  }
  // A viewer's waiting song may have been started manually. Credit it once and remove it from the line.
  const manual = state.queue.find(item => isSameTrack(item, now.track));
  if (manual && state.enabled && !state.held) {
    state.queue = state.queue.filter(item => item !== manual);
    state.playing = manual;
    state.lastTurn = { ...state.lastTurn, [manual.requestedBy]: Date.now() };
  }
  state.queue = fairQueue(state);
  // Rotation should never strand a request behind a nonexistent playlist song.
  // Empty queue alone is insufficient: a paused, unknown or real playlist keeps its turn.
  const rotationLine = state.enabled && !state.held && state.queue.length && now.hasContext === false && playlistTurn(state, now)
    ? await spotifyLine(now) : undefined;
  const plan = planSongRequestTick(state, now, Date.now(), rotationLine, !!direct || video.waiting);
  const next = plan.state;
  // Only arm automatic recovery after observing the final seconds of a standalone request.
  // Pausing in the middle, switching songs or changing devices must not look like a natural end.
  const remaining = now.track.durationMs - (now.track.progressMs ?? 0);
  if (next.standbyId && next.enabled && !next.held && next.playing?.trackId === now.track.id &&
      now.hasContext === false && now.track.progressMs != null && now.track.progressMs > 0 &&
      remaining >= 0 && remaining <= 20000) {
    next.endingRequest = { requestId: next.playing.id, deviceId: now.deviceId, show, due: Date.now() + remaining };
  } else {
    delete next.endingRequest;
  }
  if (next.playing?.queuedByElroy && (next.playing.trackId !== now.track.id || next.playing.queuedByElroy.deviceId !== now.deviceId)) {
    delete next.playing.queuedByElroy;
  }
  if (next.vote && next.vote.requestId !== next.playing?.id) delete next.vote;
  if (next.playing && isSameTrack(next.playing, now.track) && !next.playing.credited) {
    await recordActivity(next.playing.requestedBy, { type: 'songs', artist: next.playing.artists.split(', ')[0] }, next.playing.id);
    next.playing.credited = true;
  }
  const messages = [...(state.outbox?.messages ?? []), ...plan.messages];
  let intro = state.outbox?.intro ?? null;
  if (!next.pushed || next.pushed.id !== intro?.id) intro = null;
  if (!next.pushed || plan.push) {
    delete next.missingSince;
    delete next.syncHold;
  }

  if (!plan.push && next.pushed && !next.pushed.direct) {
    // Check the real order even when the host edits Spotify without changing the playing song.
    const locked = next.pushed;
    const recheck = next.missingSince && Date.now() - next.missingSince >= 12000;
    const line = await spotifyLine(now, Boolean(recheck));
    next.syncHold = !line;
    if (line?.some(item => sameSong(locked, item))) {
      delete next.missingSince;
      locked.fromTrackId = now.track.id;
      if (now.repeatState === 'off' && line[0] && sameSong(locked, line[0]) && !locked.introduced && state.enabled && !state.held &&
          now.track.durationMs - (now.track.progressMs ?? 0) <= INTRO_WHEN_REMAINING_MS) {
        locked.introduced = true;
        intro = locked;
      }
    } else if (line && Date.now() - locked.pushedAt >= 10000) {
      next.syncHold = true;
      if (!next.missingSince) next.missingSince = Date.now();
      else if (recheck) {
        next.missed = locked;
        next.pushed = null;
        intro = null;
        delete next.missingSince;
        delete next.syncHold;
        messages.push('Spotify no longer lists ' + locked.name + '. Host can restore it with !sr replay.');
      }
    }
  }

  if (plan.push) {
    const push = plan.push;
    const line = await verifiedLine(show, now, Boolean(next.playing && next.rotation !== false));
    const restore = (delay: number) => {
      next.queue.unshift(push);
      next.pushed = null;
      next.pushRetryAt = Date.now() + delay;
      next.syncHold = true;
    };
    if (!line) {
      restore(5000);
    } else {
      const alreadyQueued = line.some(item => sameSong(push, item));
      let accepted = alreadyQueued;
      if (!alreadyQueued) {
        // Persist the intent before POST. If the connection drops, reconcile instead of blindly resending.
        next.syncHold = true;
        next.outbox = undefined;
        await saveState(next);
        invalidateLine();
        const res = await spotifyUserFetch('/me/player/queue?uri=' + encodeURIComponent(push.uri) +
          '&device_id=' + encodeURIComponent(now.deviceId), { method: 'POST' }).catch(() => null);
        if (res?.ok) {
          accepted = true;
          if (next.pushed) next.pushed.queuedByElroy = { show, deviceId: now.deviceId };
        } else if (res && res.status >= 400 && res.status < 500 && res.status !== 408) {
          restore(Math.max(60000, (Number(res.headers?.get('Retry-After')) || 0) * 1000));
          if (res.status !== 404 && next.lastPushErrorId !== push.id) {
            next.lastPushErrorId = push.id;
            messages.push('⚠️ Couldn’t queue ' + push.name + ' · ' + spotifyErrorLine(res.status));
          }
        }
      }
      if (accepted) {
        delete next.pushRetryAt;
        delete next.syncHold;
        next.lastTurn = { ...next.lastTurn, [push.requestedBy]: Date.now() };
        if (next.priorityId === push.id) delete next.priorityId;
        next.queue = fairQueue(next);
      }
    }
  }
  const requestedBy = next.playing?.requestedByDisplay ?? null;
  next.outbox = !opts.deliver && (messages.length || intro) ? { messages, intro } : undefined;
  await saveState(next);
  return opts.deliver ? { messages, requestedBy, intro } : { ...idle, requestedBy };
}
