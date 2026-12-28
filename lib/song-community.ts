import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import type { SongRequest, SongRequestState } from '@/lib/song-requests';
import { sameSong, type Play } from '@/lib/song-lineup';
import { isRankingBot } from '@/lib/ranking-bots';

type Score = { keep: number; skip: number };
type Rated = Score & { id: string; name: string; artists: string; login: string };
export type SongScores = {
  contest?: { show: number; songs: Rated[] };
  djs?: Record<string, Score>;
  ratings?: { id: string; choices: Record<string, 'keep' | 'sucks'> };
};

export function rateSong(state: SongRequestState, song: SongRequest, show: number, voter: string, choice: 'keep' | 'sucks') {
  if (voter === song.requestedBy) return;
  if (state.contest?.show !== show) state.contest = { show, songs: [] };
  if (state.ratings?.id !== song.id) state.ratings = { id: song.id, choices: {} };
  const previous = state.ratings.choices[voter];
  if (previous === choice) return;
  state.ratings.choices = { ...state.ratings.choices, [voter]: choice };
  const login = song.requestedBy;
  let rated = state.contest.songs.find(r => r.id === song.id);
  if (!rated) {
    rated = { id: song.id, login, name: song.name, artists: song.artists, skip: 0, keep: 0 };
    state.contest.songs.push(rated);
  }
  const key = '@' + login;
  const dj = (state.djs ??= {})[key] ??= { skip: 0, keep: 0 };
  for (const entry of [rated, dj]) {
    if (previous === 'keep') entry.keep--;
    if (previous === 'sucks') entry.skip--;
    entry[choice === 'keep' ? 'keep' : 'skip']++;
  }
}

export function winnerCard(state: SongScores, show?: number | null) {
  if (!state.contest || (show && state.contest.show !== show)) return;
  const best = state.contest.songs.filter(s => !isRankingBot(s.login) && s.keep > s.skip)
    .sort((a,b) => (b.keep - b.skip) - (a.keep - a.skip) || b.keep - a.keep)[0];
  if (!best) return;
  return { username: best.login, title: 'Song of the Stream', detail: best.name + ' — ' + best.artists + ' · ' + best.keep + ' keep / ' + best.skip + ' skip' };
}

export function djStats(state: SongScores, login: string, leaders: boolean) {
  const all = Object.entries(state.djs ?? {});
  if (leaders) {
    const top = all.filter(([name,s]) => !isRankingBot(name) && s.keep > s.skip)
      .sort(([,a],[,b]) => b.keep - b.skip - (a.keep - a.skip) || b.keep - a.keep).slice(0,5);
    return 'Top DJs by net votes · ' + (top.map(([name,s]) => name + ' +' + (s.keep - s.skip)).join(' · ') || 'No positive scores yet.');
  }
  const stats = state.djs?.['@' + login];
  return '@' + login + (stats ? ' DJ votes · ' + stats.keep + ' keep / ' + stats.skip + ' skip · ' +
    Math.round(100 * stats.keep / (stats.keep + stats.skip)) + '% positive' : ' no DJ votes yet. Request a song with !sr when open.');
}

const favorites = new Map<string, Play[]>();
export async function bookmarks(login: string, current?: Play, page = 1) {
  const key = 'elroy:sr:favorites:' + login;
  const raw = hasRedisStorage() ? await redisCommand(['GET', key]) : null;
  let list: Play[] = typeof raw === 'string' ? JSON.parse(raw) : favorites.get(key) ?? [];
  if (current) {
    list = [current, ...list.filter(item => !sameSong(item, current))].slice(0, 50);
    if (hasRedisStorage()) await redisCommand(['SET', key, JSON.stringify(list)]);
    else favorites.set(key, list);
    return '@' + login + ' saved ' + current.name + ' — ' + current.artists + ' to !favorites.';
  }
  const items = list.slice((page - 1) * 3, page * 3);
  return '@' + login + ' ' + (items.length ? items.map(item => item.name.slice(0,55) + ' — ' + item.artists.slice(0,40)).join(' · ') +
    (page * 3 < list.length ? ' · More with !favorites ' + (page + 1) : '') : 'No favorites here. Type !save during a song.');
}
