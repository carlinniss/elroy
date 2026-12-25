import { transcriptDate } from '@/lib/transcript';
import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import { currentSeasonId, getTriviaSeasonLeaders } from '@/lib/trivia-scores';

export type Leader = { username: string; score: number };
export type ViewerRanks = Record<'chat' | 'regulars' | 'trivia', Leader[]>;
const TEN_SECONDS = 10_000;

// Update both rankings together. Replayed messages inside the cooldown earn no extra credit.
const update = `
if redis.call('SET', KEYS[3], '1', 'NX', 'PX', 10000) then
  redis.call('ZINCRBY', KEYS[1], 1, ARGV[1])
  if redis.call('SADD', KEYS[4], ARGV[1]) == 1 then
    redis.call('ZINCRBY', KEYS[2], 1, ARGV[1])
  end
  redis.call('EXPIRE', KEYS[1], 3456000)
  redis.call('EXPIRE', KEYS[2], 3456000)
  redis.call('EXPIRE', KEYS[4], 172800)
end
return 1`;

let month = '';
const local = new Map<string, { chat: number; regulars: number; day: string; last: number }>();
function period(now: Date) {
  const id = currentSeasonId(now);
  if (month !== id) { local.clear(); month = id; }
  return 'elroy:ranks:' + id;
}

export async function creditChat(username: string, now = new Date()) {
  const prefix = period(now);
  const day = transcriptDate(now);
  if (hasRedisStorage()) {
    await redisCommand(['EVAL', update, 4, prefix + ':chat', prefix + ':regulars',
      prefix + ':cooldown:' + username, prefix + ':day:' + day, username]);
    return;
  }
  const entry = local.get(username) ?? { chat: 0, regulars: 0, day: '', last: -Infinity };
  if (now.getTime() - entry.last < TEN_SECONDS) return;
  entry.chat++;
  if (entry.day !== day) entry.regulars++;
  local.set(username, { ...entry, day, last: now.getTime() });
}

export async function getViewerRanks(): Promise<ViewerRanks> {
  const prefix = period(new Date());
  async function top(category: 'chat' | 'regulars'): Promise<Leader[]> {
    if (hasRedisStorage()) {
      const rows = await redisCommand(['ZREVRANGE', prefix + ':' + category, 0, 2, 'WITHSCORES']);
      const leaders: Leader[] = [];
      if (Array.isArray(rows)) {
        for (let i = 0; i < rows.length; i += 2) leaders.push({ username: String(rows[i]), score: Number(rows[i + 1]) });
      }
      return leaders;
    }
    return Array.from(local, ([username, row]) => ({ username, score: row[category] }))
      .sort((a,b) => b.score - a.score || b.username.localeCompare(a.username)).slice(0, 3);
  }
  const [chat, regulars, season] = await Promise.all([top('chat'), top('regulars'), getTriviaSeasonLeaders()]);
  return { chat, regulars, trivia: season.leaders.slice(0, 3) };
}
