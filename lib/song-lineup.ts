import type { SongRequest, SongRequestState } from '@/lib/song-requests';
import type { SpotifyLine } from '@/lib/spotify-lineup';
import type { SpotifyNowPlayingSnapshot, SpotifyTrackSnapshot } from '@/lib/spotify';

type Song = Pick<SongRequest, 'name' | 'artists' | 'trackId'>;
export type Play = Song & { at: number; show: number };
export type Lineup = {
  /** Start a request directly over personal playback, reserving each viewer's full turn. */
  direct?: boolean;
  /** Missing in older saved queues. Only an explicit opt-out allows consecutive requests. */
  rotation?: boolean;
  /** Host-selected track Spotify returns to at zero after standalone playback ends. */
  standbyId?: string;
  history?: Play[];
  saved?: SongRequest[];
  blocked?: { kind: 'artist' | 'song'; name: string }[];
  theme?: '90s' | 'rnb';
  maxMinutes?: number;
  limit?: number;
  goldenShow?: number;
  show?: number;
};
export function normalize(text: string) {
  return text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
}
function title(text: string) {
  return normalize(text.replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\s[-–—]\s.*$/, ' ').replace(/\s+(?:feat\.?|ft\.?)\s+.*$/i, '')) || normalize(text);
}
function lead(song: Song) {
  return normalize(song.artists.split(', ')[0]);
}
export function sameSong(a: Song, b: Song) {
  return a.trackId === b.trackId || (title(a.name) === title(b.name) && lead(a) === lead(b));
}
export function fromTrack(track: SpotifyTrackSnapshot): Song {
  return { name: track.name, trackId: track.id, artists: track.artists.join(', ') };
}
export function notePlay(state: Lineup, track: SpotifyTrackSnapshot, show: number) {
  const last = state.history?.[0];
  if (last?.show === show && last.trackId === track.id) return false;
  state.history = [{ ...fromTrack(track), show, at: Date.now() }, ...(state.history ?? [])].slice(0, 800);
  return true;
}
export function recentlyPlayed(state: Lineup, song: Song) {
  return state.history?.some(item => Date.now() - item.at < 3600000 && sameSong(item, song));
}
export function isBlocked(state: Lineup, song: Song) {
  return state.standbyId === song.trackId || state.blocked?.some(rule => rule.kind === 'artist'
    ? song.artists.split(', ').some(name => normalize(name) === normalize(rule.name))
    : title(rule.name) === title(song.name));
}
export function artistResting(previous: Song[], song: Song) {
  return previous.length >= 2 && previous.slice(0, 2).every(item => lead(item) === lead(song));
}
export function preceding(state: SongRequestState): Song[] {
  const plays = (state.history ?? []).filter(p => p.show === state.show && Date.now() - p.at < 3600000).slice(0, 2);
  return state.pushed ? [state.pushed, ...plays] : plays;
}
export function readyToSend(state: SongRequestState, song: Song) {
  return !isBlocked(state, song) && !recentlyPlayed(state, song) && !artistResting(preceding(state), song);
}
export function shuffleWaiting(queue: SongRequest[]) {
  // Randomize the order of requesters, retaining their own song order across Redis reloads.
  const users = [...new Set(queue.map(item => item.requestedBy))];
  for (let i = users.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [users[i], users[j]] = [users[j], users[i]];
  }
  for (const item of queue) item.shuffle = users.indexOf(item.requestedBy);
}
export function upcoming(state: SongRequestState) {
  return state.pushed ? [state.pushed, ...state.queue] : state.queue;
}
export function emptyPlaybackLine(playback?: Pick<SpotifyNowPlayingSnapshot, 'hasContext'> | null, line?: SpotifyLine | null) {
  return playback?.hasContext === false && line?.length === 0;
}
export function playlistTurn(state: SongRequestState, playback?: SpotifyNowPlayingSnapshot | null, line?: SpotifyLine | null) {
  if (state.rotation === false || !playback?.playing || !playback.track) return false;
  if (emptyPlaybackLine(playback, line) || (state.pushed && !sameSong(state.pushed, fromTrack(playback.track)))) return false;
  const current = fromTrack(playback.track);
  return Boolean((state.playing && sameSong(state.playing, current)) ||
    (state.pushed && sameSong(state.pushed, current)));
}
export function waitLabel(state: SongRequestState, song: SongRequest, playback?: SpotifyNowPlayingSnapshot | null, line?: SpotifyLine | null) {
  const track = playback?.track;
  if (state.direct) {
    if (!state.enabled || state.held) return 'on hold';
    if (!playback?.deviceId || (state.pinnedDevice && state.pinnedDevice !== playback.deviceId)) return 'waiting for stream device';
    if (state.pushed === song) return 'confirming playback';
    if (state.pushed || state.queue[0] !== song) return 'in line';
    if (!readyToSend(state, song)) return 'waiting for cooldown';
    if (track && state.playing && sameSong(state.playing, fromTrack(track))) return 'after current request';
    if (!playback.playing && track?.progressMs) return 'Spotify paused';
    return 'up next';
  }
  if (!playback?.playing || !track || track.progressMs == null || !playback.deviceId ||
      (state.pinnedDevice && playback.deviceId !== state.pinnedDevice)) return 'waiting for stream music';
  let ms = Math.max(0, track.durationMs - track.progressMs);
  if (playback.repeatState !== 'off') return 'waiting for repeat off';
  if (!line) return 'Spotify sync pending';
  let playlistIndex = 0;
  let needsPlaylist = playlistTurn(state, playback, line);
  if (state.pushed) {
    const index = line.findIndex(item => sameSong(item, state.pushed!));
    if (index < 0) return 'confirming Spotify order';
    playlistIndex = index + 1;
    for (const item of line.slice(0, index)) {
      if (!item.durationMs) return 'ETA pending';
      ms += item.durationMs;
    }
  }
  const previous: Song[] = (state.history ?? []).filter(p => p.show === state.show).slice(0, 2);
  for (const item of upcoming(state)) {
    if (item !== state.pushed) {
      if (!state.enabled || state.held || (state.pushRetryAt ?? 0) > Date.now()) return 'paused';
      if (needsPlaylist) {
        const interlude = line[playlistIndex++];
        if (!interlude?.durationMs || state.queue.some(req => sameSong(req, interlude))) return 'playlist turn · ETA pending';
        ms += interlude.durationMs;
        previous.unshift(interlude);
      }
      if (recentlyPlayed(state, item) || artistResting(previous, item)) return 'waiting for a song change';
    }
    if (item === song) return ms < 60000 ? 'under 1 min' : '~' + Math.ceil(ms / 60000) + ' min';
    if (!item.durationMs) return 'ETA pending';
    ms += item.durationMs;
    previous.unshift(item);
    needsPlaylist = state.rotation !== false && !(playback.hasContext === false && playlistIndex >= line.length);
  }
  return 'ETA pending';
}

export function manageLineup(state: SongRequestState, command: string) {
  const [action, arg, ...rest] = command.trim().toLowerCase().split(/\s+/);
  const ok = (message: string) => ({ ok: true, messages: [message] });
  const fail = (message: string) => ({ ok: false, messages: [message] });
  if (action === 'rotation') {
    if (rest.length || (arg !== 'on' && arg !== 'off')) return fail('Use !sr rotation on or !sr rotation off.');
    state.rotation = arg === 'on';
    state.direct = !state.rotation;
    return ok(state.rotation ? 'Rotation ON · one playlist song between requests.' : 'Rotation OFF · requests take priority over personal music.');
  }
  if (action === 'limit' || action === 'max') {
    const max = action === 'limit' ? 20 : 60;
    if (rest.length || (arg !== 'default' && (!/^\d+$/.test(arg) || +arg < 1 || +arg > max)))
      return fail('Use !sr ' + action + ' 1–' + max + ' or default.');
    const value = arg === 'default' ? undefined : Number(arg);
    if (action === 'limit') {
      state.limit = value;
      return ok(value ? 'Pending limit per viewer is now ' + value + '.' : 'Tier limits restored.');
    }
    state.maxMinutes = value;
    return ok('New requests can be up to ' + (value ?? 7) + ' minutes long.');
  }
  if (action === 'theme') {
    if (rest.length || !['90s', 'rnb', 'anything'].includes(arg)) return fail('Use !sr theme 90s, rnb or anything.');
    state.theme = arg === '90s' || arg === 'rnb' ? arg : undefined;
    return ok('Theme for new requests · ' + (state.theme ?? 'anything') + '.');
  }
  if (action === 'shuffle' && !arg) {
    shuffleWaiting(state.queue);
    return ok('Shuffled the waiting line by requester. Locked songs stay put.');
  }
  if (action === 'savequeue' && !arg) {
    if (state.saved?.length) return fail('There’s already a saved line. Use !sr loadqueue first.');
    if (!state.queue.length) return fail('No waiting requests to save.');
    state.saved = state.queue;
    state.queue = [];
    return ok('Parked ' + state.saved.length + ' waiting requests. Bring them back with !sr loadqueue.');
  }
  if (action === 'loadqueue' && !arg) {
    if (!state.saved?.length) return fail('No saved requests.');
    if (state.queue.length) return fail('Let the waiting line empty before restoring saved requests.');
    state.queue = state.saved;
    delete state.saved;
    return ok('Restored ' + state.queue.length + ' requests.');
  }
  if (action === 'blocked') {
    return ok('Blocked · ' + (state.blocked?.map(rule => rule.kind + ' ' + rule.name).join(' · ') || 'none').slice(0, 420));
  }
  if (action === 'block' || action === 'unblock') {
    const name = rest.join(' ');
    const key = arg === 'artist' ? normalize : title;
    if ((arg !== 'song' && arg !== 'artist') || !key(name) || name.length > 120)
      return fail('Use !sr ' + action + ' artist <name> or !sr ' + action + ' song <title>.');
    state.blocked = (state.blocked ?? []).filter(rule => rule.kind !== arg || key(rule.name) !== key(name));
    if (action === 'unblock') return ok('Unblocked ' + arg + ' ' + name + '.');
    state.blocked.push({ kind: arg, name });
    const before = state.queue.length + (state.saved?.length ?? 0);
    state.queue = state.queue.filter(item => !isBlocked(state, item));
    state.saved = state.saved?.filter(item => !isBlocked(state, item));
    if (state.missed && isBlocked(state, state.missed)) delete state.missed;
    const removed = before - state.queue.length - (state.saved?.length ?? 0);
    return ok('Blocked ' + arg + ' ' + name + '. Removed ' + removed + ' waiting or saved.' +
      (state.pushed && isBlocked(state, state.pushed) ? ' One already sent to Spotify.' : ''));
  }
  return fail('Check !elroycommands for song controls.');
}
