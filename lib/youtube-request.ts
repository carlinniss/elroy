export function isYouTubeLink(text: string) {
  return /^(?:https?:\/\/)?(?:www\.|music\.|m\.)?(?:youtu\.be|youtube\.com)\/\S*$/i.test(text.trim());
}

/** Parse a single shared video, never a playlist or an arbitrary URL supplied by chat. */
export function youtubeVideoId(text: string): string | null {
  const link = text.trim();
  if (!isYouTubeLink(link)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(link) ? link : 'https://' + link);
    if (url.port || url.username || url.password) return null;
    const path = url.pathname.replace(/\/$/, '');
    const id = /^(?:www\.)?youtu\.be$/i.test(url.hostname) ? path.slice(1)
      : path === '/watch' ? url.searchParams.get('v') : path.match(/^\/(?:shorts|embed|live)\/([^/]+)$/)?.[1];
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export type VideoSong = { title: string; artist: string };
const versions = /\b(?:remix|cover|karaoke|reaction|instrumental|sped up|slowed|nightcore|mashup|live|acoustic|tutorial|full album|playlist|dj mix|compilation)\b/i;
function clean(value: string) {
  return value.replace(/\s+(?:ft\.?|feat\.?|featuring)\s+.+$/i, '')
    .replace(/\s*[\[(](?:ft\.?|feat\.?|featuring)\s+.*?[)\]]/gi, '')
    .replace(/(?:\s+|[\[(|])\s*(?:official\s+)?(?:music video|video clip|lyric(?:s| video)?|audio|visuali[sz]er|video|hd|4k|hq)(?:\s+(?:hd|4k|hq))?\s*[)\]]?\s*$/i, '')
    .replace(/^["“”']|["“”']$/g, '').trim();
}
function key(value: string) {
  return value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
}

export function videoSong(title: string, author: string): VideoSong | null {
  if (versions.test(title) || /https?:|spotify:|[<>]/i.test(title)) return null;
  const label = clean(clean(title.trim()));
  const dash = label.match(/^(.+?)\s+[-–—|]\s+(.+)$/);
  const by = label.match(/^(.+?)\s+by\s+(.+)$/i);
  const artist = clean(dash?.[1] ?? by?.[2] ?? author.replace(/\s*-\s*Topic$|VEVO$|\s+Official(?:\s+Channel)?$/i, ''));
  const song = clean(dash?.[2] ?? by?.[1] ?? label);
  if (!key(artist) || !key(song) || key(artist) === key(song) || artist.length > 90 || song.length > 160) return null;
  return { title: song, artist };
}

export function matchesVideo(want: VideoSong, track: { name?: string; artists?: Array<{ name?: string }> }) {
  const name = track.name ?? '';
  if (versions.test(name) || key(clean(name.replace(/\s+-\s+(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?$/i, ''))) !== key(want.title)) return false;
  const artists = (track.artists ?? []).map(a => key(a.name ?? '')).filter(Boolean);
  return artists[0] === key(want.artist) || artists.join('') === key(want.artist);
}

export async function readVideoSong(id: string): Promise<VideoSong | null> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const meta = new URL('https://www.youtube.com/oembed');
  meta.searchParams.set('url', 'https://www.youtube.com/watch?v=' + id);
  meta.searchParams.set('format', 'json');
  try {
    const res = await fetch(meta, { redirect: 'error', signal: AbortSignal.timeout(3500) });
    if (!res.ok) return null;
    const data = await res.json();
    if (typeof data.title !== 'string') return null;
    return videoSong(data.title, typeof data.author_name === 'string' ? data.author_name : '');
  } catch {
    return null;
  }
}
