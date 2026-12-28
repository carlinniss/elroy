export type EmoteUse = { id: string; name: string; count: number };

// Read Twitch's inclusive character ranges, never infer emotes from plain words.
export function emoteUses(message: string, tags?: Record<string, string[]> | null): EmoteUse[] {
  if (!tags) return [];
  const chars = Array.from(message);
  return Object.entries(tags).flatMap(([id, ranges]) => {
    if (!Array.isArray(ranges)) return [];
    let name = '';
    let count = 0;
    for (const range of new Set(ranges)) {
      if (!/^\d+-\d+$/.test(range)) continue;
      const [start, end] = range.split('-').map(Number);
      if (end < start || end >= chars.length) continue;
      const token = chars.slice(start, end + 1).join('');
      if (/\s/.test(token) || (name && token !== name)) continue;
      name = token;
      count++;
    }
    return count ? [{ id, name, count }] : [];
  });
}
