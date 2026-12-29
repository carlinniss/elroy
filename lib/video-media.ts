import { fetchSpotifyNowPlaying, spotifyUserFetch } from './spotify';
import { validDuration, type VideoRun } from './video-requests';

// Only canonical IDs ever reach YouTube. No viewer URL is fetched or rendered.
export async function videoMetadata(id: string) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const key = process.env.YOUTUBE_DATA_API_KEY?.trim() || process.env.YOUTUBE_API_KEY?.trim();
  const url = new URL(key ? 'https://www.googleapis.com/youtube/v3/videos' : 'https://www.youtube.com/oembed');
  url.search = new URLSearchParams(key ? { id, part: 'snippet,contentDetails,status' }
    : { format: 'json', url: 'https://www.youtube.com/watch?v=' + id }).toString();
  try {
    const res = await fetch(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4500),
      headers: key ? { 'X-Goog-Api-Key': key } : {} });
    if (!res.ok) return null;
    const data = await res.json();
    const entry = data.items?.[0];
    let seconds: number | undefined;
    if (key) {
      const details = entry?.contentDetails;
      const duration = /^PT(?:(\d+)M)?(?:(\d+)S)?$/.exec(details?.duration);
      if (entry?.id !== id || entry.status?.embeddable !== true || entry.status?.uploadStatus !== 'processed' ||
        entry.snippet?.liveBroadcastContent !== 'none' || details?.contentRating?.ytRating === 'ytAgeRestricted' ||
        !duration || !validDuration(Number(duration[1] || 0)*60 + Number(duration[2] || 0))) return null;
      seconds = Number(duration[1] || 0)*60 + Number(duration[2] || 0);
    }
    const clean = (value: unknown) => typeof value === 'string'
      ? value.replace(/[\p{C}@]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const title = clean(key ? entry.snippet.title : data.title);
    const author = clean(key ? entry.snippet.channelTitle : data.author_name);
    return title && author ? { title, author, seconds } : null;
  } catch { return null; }
}

async function transport(action: 'play' | 'pause', device: string) {
  return (await spotifyUserFetch('/me/player/' + action + '?device_id=' + encodeURIComponent(device),
    { method: 'PUT', signal: AbortSignal.timeout(4000) }))?.ok;
}

export async function pauseForVideo(p: Awaited<ReturnType<typeof fetchSpotifyNowPlaying>>): Promise<VideoRun['music']> {
  if (p.reason === 'api_error' || p.reason === 'auth_expired') throw Error('Check Spotify before playing.');
  if (!p.playing) return;
  if (!p.deviceId || !p.track || p.track.progressMs == null || !await transport('pause', p.deviceId)) {
    throw Error('Spotify could not be paused. Pause it manually before playing.');
  }
  return { device: p.deviceId, track: p.track.id, position: p.track.progressMs };
}

export async function resumeAfterVideo(music: VideoRun['music']) {
  if (!music) return '';
  try {
    const p = await fetchSpotifyNowPlaying(true);
    if (p.playing) return '';
    if (p.deviceId !== music.device || p.track?.id !== music.track || p.track.progressMs == null ||
        Math.abs(p.track.progressMs - music.position) > 5000) return ' Spotify changed or is unavailable. Resume manually.';
    // No URI or position: resume the same device in place, preserving its queue.
    if (await transport('play', music.device)) return ' Spotify resumed.';
  } catch { /* Keep the video stopped even if Spotify is unavailable. */ }
  return ' Check Spotify to resume manually.';
}
