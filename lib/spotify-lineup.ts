import { fetchSpotifyNowPlaying, spotifyUserFetch, type SpotifyNowPlayingSnapshot } from '@/lib/spotify';
import { fetchStreamViaHelix, getBroadcasterLogin } from '@/lib/twitch';
import { activeShowStart } from '@/lib/recognition';
import { fromTrack, sameSong } from '@/lib/song-lineup';

export type SpotifyLine = { trackId: string; name: string; artists: string; durationMs: number }[];
type Item = { id?: string; name?: string; artists?: { name?: string }[]; duration_ms?: number };
function song(item: Item) {
  return { trackId: item.id || '', name: item.name || 'Unknown', artists: item.artists?.map(a => a.name).join(', ') ?? '', durationMs: item.duration_ms || 0 };
}
let cached: { at: number; device: string; id: string; line: SpotifyLine } | undefined;
let retryAt = 0;
export function invalidateLine() { cached = undefined; }

// Never treat a failed read or a track transition as an empty Spotify queue.
export async function spotifyLine(snapshot: SpotifyNowPlayingSnapshot, fresh = false): Promise<SpotifyLine | null> {
  const { track, deviceId } = snapshot;
  if (!track?.id || !deviceId || Date.now() < retryAt) return null;
  if (!fresh && cached && cached.device === deviceId && cached.id === track.id && Date.now() - cached.at < 15000) return cached.line;
  invalidateLine();
  try {
    const res = await spotifyUserFetch('/me/player/queue');
    if (res?.ok) {
      const data = await res.json() as { currently_playing?: Item; queue?: Item[] };
      if (data.currently_playing && (snapshot.playing ? sameSong(fromTrack(track), song(data.currently_playing))
        : data.currently_playing.id === track.id) && Array.isArray(data.queue)) {
        const line = data.queue.map(song);
        cached = { at: Date.now(), device: deviceId, id: track.id, line };
        return line;
      }
      retryAt = Date.now() + 3000;
    } else {
      const seconds = Number(res?.headers?.get('Retry-After'));
      retryAt = Date.now() + 1000 * Math.max(10, seconds || 15);
    }
  } catch {
    retryAt = Date.now() + 10000;
  }
  return null;
}

// The OBS heartbeat is useful for normal polling. Confirm Twitch again before a playback mutation.
export async function stillLive(show: number) {
  const id = process.env.TWITCH_CLIENT_ID;
  const secret = process.env.TWITCH_CLIENT_SECRET;
  if (id && secret) {
    const login = getBroadcasterLogin();
    if (!login) return false;
    const stream = await fetchStreamViaHelix(login, id, secret).catch(() => null);
    if (stream?.status !== 'live') return false;
  }
  return await activeShowStart() === show;
}

// Do not combine a repeat change and a queue write. Wait for a later playback poll to confirm it.
export async function clearStreamRepeat(show: number, device: string) {
  if (!await stillLive(show)) return 15000;
  const fresh = await fetchSpotifyNowPlaying(true);
  if (!fresh.playing || !fresh.track || fresh.deviceId !== device ||
      (fresh.repeatState !== 'track' && fresh.repeatState !== 'context') || await activeShowStart() !== show) return 5000;
  const res = await spotifyUserFetch('/me/player/repeat?state=off&device_id=' + encodeURIComponent(device), { method: 'PUT' });
  invalidateLine();
  return res?.ok ? 15000 : Math.max(60000, (Number(res?.headers.get('Retry-After')) || 0) * 1000);
}

export async function verifiedLine(show: number, snapshot: SpotifyNowPlayingSnapshot, requireEmpty = false) {
  if (snapshot.repeatState !== 'off' || !snapshot.deviceId || !snapshot.track?.id || !await stillLive(show)) return null;
  const line = await spotifyLine(snapshot, true);
  if (!line || (requireEmpty && line.length)) return null;
  const fresh = await fetchSpotifyNowPlaying(true);
  if (requireEmpty && fresh.hasContext !== false) return null;
  if (!fresh.playing || fresh.repeatState !== 'off' || fresh.deviceId !== snapshot.deviceId || fresh.track?.id !== snapshot.track.id ||
    fresh.track.progressMs == null || snapshot.track.progressMs == null ||
    Math.abs(fresh.track.progressMs - snapshot.track.progressMs) > 8000 || await activeShowStart() !== show) return null;
  return line;
}

export function atStandby(snapshot: SpotifyNowPlayingSnapshot, id?: string) {
  return Boolean(id && snapshot.connected && !snapshot.playing && snapshot.pausedOnComputer && snapshot.deviceId &&
    snapshot.repeatState === 'off' && snapshot.hasContext === false && snapshot.track?.id === id &&
    snapshot.track.progressMs === 0);
}

/** Never issue a bare resume. A manual pause or queue change cancels the operation. */
export async function startFromStandby(show: number, snapshot: SpotifyNowPlayingSnapshot, id: string, uri: string) {
  if (!atStandby(snapshot, id) || !snapshot.deviceId || !/^spotify:track:[a-zA-Z0-9]{22}$/.test(uri)
    || uri === 'spotify:track:' + id || !await stillLive(show)) return null;
  const line = await spotifyLine(snapshot, true);
  if (line?.length !== 0) return null;
  const fresh = await fetchSpotifyNowPlaying(true);
  if (fresh.deviceId !== snapshot.deviceId || !atStandby(fresh, id) || await activeShowStart() !== show) return null;
  invalidateLine();
  return spotifyUserFetch('/me/player/play?device_id=' + encodeURIComponent(snapshot.deviceId), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uris: [uri] }),
  });
}
