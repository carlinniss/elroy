import { transcriptDate } from '@/lib/transcript';
import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import { combinedTriviaLeaders, triviaPointsFor } from '@/lib/trivia-scores';
import { isRankingBot, rankingBotCount } from '@/lib/ranking-bots';

export type Leader = { username: string; score: number };
export type ViewerRanks = Record<'chat' | 'regulars' | 'trivia', Leader[]>;
const TEN_SECONDS = 10_000;

// Update both rankings together. Replayed messages inside the cooldown earn no extra credit.
const update = `
if redis.call('SET', KEYS[3], '1', 'NX', 'PX', 10000) then
  local points = redis.call('ZINCRBY', KEYS[1], 1, ARGV[1])
  if redis.call('SADD', KEYS[4], ARGV[1]) == 1 then
    redis.call('ZINCRBY', KEYS[2], 1, ARGV[1])
  end
  redis.call('EXPIRE', KEYS[4], 172800)
  return {points, redis.call('ZSCORE', KEYS[2], ARGV[1])}
end
return nil`;

const prefix = 'elroy:ranks:all';
const local = new Map<string, { chat: number; regulars: number; day: string; last: number }>();
// Old monthly boards expired 40 days after their last write. Three calendar
// months covers every retained board, even across February. Never sum twice.
const migrate = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
for i = 2,3 do
  if redis.call('EXISTS', KEYS[i]) == 0 then
    redis.call('ZUNIONSTORE', KEYS[i], 3, KEYS[i+2], KEYS[i+4], KEYS[i+6])
  end
end
redis.call('SET', KEYS[1], '1')
return 1`;
let initialized: Promise<unknown> | undefined;
async function ensureRanks(day: string) {
  if (!hasRedisStorage()) return;
  const d = new Date(day);
  const months = [0,1,2].map(offset => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - offset, 1)).toISOString().slice(0,7));
  const sources = months.flatMap(month => ['chat','regulars'].map(kind => 'elroy:ranks:' + month + ':' + kind));
  initialized ??= redisCommand(['EVAL', migrate, 9, prefix + ':imported', prefix + ':chat', prefix + ':regulars', ...sources])
    .catch(err => { initialized = undefined; throw err; });
  await initialized;
}

export async function creditChat(username: string, now = new Date()) {
  if (isRankingBot(username)) return;
  const day = transcriptDate(now);
  await ensureRanks(day);
  // Keep the same daily set across deployment to prevent duplicate day credit.
  const legacy = 'elroy:ranks:' + day.slice(0, 7);
  if (hasRedisStorage()) {
    const result = await redisCommand(['EVAL', update, 4, prefix + ':chat', prefix + ':regulars',
      legacy + ':cooldown:' + username, legacy + ':day:' + day, username]);
    if (Array.isArray(result)) return { chat: Number(result[0]), regulars: Number(result[1]) };
    return;
  }
  const entry = local.get(username) ?? { chat: 0, regulars: 0, day: '', last: -Infinity };
  if (now.getTime() - entry.last < TEN_SECONDS) return;
  entry.chat++;
  if (entry.day !== day) entry.regulars++;
  local.set(username, { ...entry, day, last: now.getTime() });
  return { chat: entry.chat, regulars: entry.regulars };
}

export async function getViewerScores(login: string, now = new Date()) {
  if (isRankingBot(login)) return { chat: 0, regulars: 0, trivia: 0 };
  await ensureRanks(transcriptDate(now));
  async function score(category: 'chat' | 'regulars') {
    if (hasRedisStorage()) return Number(await redisCommand(['ZSCORE', prefix + ':' + category, login]));
    return local.get(login)?.[category] ?? 0;
  }
  const [chat, regulars, trivia] = await Promise.all([
    score('chat'), score('regulars'), triviaPointsFor(login),
  ]);
  return { chat, regulars, trivia };
}

export async function getViewerRanks(): Promise<ViewerRanks> {
  await ensureRanks(transcriptDate());
  async function top(category: 'chat' | 'regulars'): Promise<Leader[]> {
    if (hasRedisStorage()) {
      const rows = await redisCommand(['ZREVRANGE', prefix + ':' + category, 0, 2 + rankingBotCount, 'WITHSCORES']);
      const leaders: Leader[] = [];
      if (Array.isArray(rows)) {
        for (let i = 0; i < rows.length && leaders.length < 3; i += 2) {
          const username = String(rows[i]);
          if (!isRankingBot(username)) leaders.push({ username, score: Number(rows[i + 1]) });
        }
      }
      return leaders;
    }
    return Array.from(local, ([username, row]) => ({ username, score: row[category] }))
      .filter(row => !isRankingBot(row.username))
      .sort((a,b) => b.score - a.score || b.username.localeCompare(a.username)).slice(0, 3);
  }
  const [chat, regulars, trivia] = await Promise.all([top('chat'), top('regulars'), combinedTriviaLeaders(3)]);
  return { chat, regulars, trivia };
}
