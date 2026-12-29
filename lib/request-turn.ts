import { hasRedisStorage, redisCommand } from './redis-rest';
import type { SongRequestState } from './song-requests';
import { fromTrack, sameSong } from './song-lineup';
import type { SpotifyNowPlayingSnapshot } from './spotify';

export const STATE_KEY = 'elroy:sr:state';
export const songStore = globalThis as typeof globalThis & { __elroySongRequests?: SongRequestState; __elroyQueueWork?: Promise<void> };

export async function storedSongs(): Promise<SongRequestState | undefined> {
  if (!hasRedisStorage()) return songStore.__elroySongRequests;
  const raw = await redisCommand(['GET', STATE_KEY]);
  if (typeof raw === 'string' && raw) return JSON.parse(raw);
}

// A successful play write can lead Spotify's read endpoint by several seconds.
// Protect that transition, as well as a manual pause during a viewer's track.
export function songInProgress(s: SongRequestState | undefined, p: SpotifyNowPlayingSnapshot, show: number) {
  if (!s) return false;
  if (s.pushed?.direct && s.pushed.queuedByElroy?.show === show && Date.now() - s.pushed.pushedAt < 15000) return true;
  if (!p.track || (s.pinnedDevice && s.pinnedDevice !== p.deviceId)) return false;
  const track = fromTrack(p.track);
  const match = (s.show === show && s.playing && sameSong(s.playing, track)) ||
    (s.pushed && sameSong(s.pushed, track)) ||
    (s.enabled && !s.held && s.queue.some(item => sameSong(item, track)));
  if (!match) return false;
  if (p.playing || p.track.progressMs == null) return true;
  return p.track.progressMs > 0 && p.track.progressMs < p.track.durationMs - 1000;
}
