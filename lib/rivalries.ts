import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import { isOffensiveUsername } from '@/lib/offensive-username';

type Match = 'trivia' | 'casino';
const prefix = 'elroy:rivals:';
const rounds = new Set<string>();
const local = new Map<string, number>();

// One result per pair in a shared round. Keys use alphabetical order so both
// players read the same record from opposite sides.
const save = `
if not redis.call('SET', KEYS[1], '1', 'NX', 'EX', 172800) then return end
for i = 1, #ARGV do
  redis.call('HINCRBY', KEYS[2], ARGV[i], 1)
end
return 1`;

export async function recordMatch(game: Match, round: string, scores: Map<string, number>) {
  const players = [...scores.keys()].sort();
  if (game === 'trivia') players.sort((a, b) => scores.get(b)! - scores.get(a)!);
  const fields: string[] = [];
  for (let i = 0; i < players.length; i++) {
    if (game === 'trivia' && i > 0) break;
    for (let j = i + 1; j < players.length; j++) {
      const [a, b] = [players[i], players[j]].sort();
      const diff = scores.get(a)! - scores.get(b)!;
      // In trivia, only the winner faces each of the other contestants.
      if (game === 'trivia' && !diff) continue;
      const result = diff === 0 ? 'tie' : diff > 0 ? 'a' : 'b';
      fields.push([a, b, game, result].join(':'));
    }
  }
  if (!fields.length) return;
  const key = prefix + game + ':' + round;
  if (hasRedisStorage()) {
    await redisCommand(['EVAL', save, 2, key, prefix + 'results', ...fields]);
  } else if (!rounds.has(key)) {
    rounds.add(key);
    for (const field of fields) local.set(field, (local.get(field) ?? 0) + 1);
  }
}

// Look up only pairs who checked in on this stream. No inference about friendships.
export async function reunion(login: string, recent: string[]) {
  const names = recent.filter(name => name !== login && !isOffensiveUsername(name)).slice(0, 12);
  if (!names.length) return;
  const fields = names.flatMap(name => {
    const pair = [login, name].sort().join(':');
    return ['trivia:a', 'trivia:b', 'casino:a', 'casino:b', 'casino:tie'].map(suffix => pair + ':' + suffix);
  });
  const results = hasRedisStorage() ? await redisCommand(['HMGET', prefix + 'results', ...fields]) : fields.map(f => local.get(f));
  if (!Array.isArray(results)) return;
  for (let i = 0; i < names.length; i++) {
    const [a,b,c,d,t] = results.slice(i * 5, i * 5 + 5).map(n => Number(n ?? 0));
    if (a + b || c + d + t) return { name: names[i], game: a + b ? 'trivia' : 'casino' };
  }
}

export async function rivalry(login: string, target: string) {
  const rival = target.trim().replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9_]{1,25}$/.test(rival) || isOffensiveUsername(rival) || rival === login) {
    return 'Type !elroyrival @viewer to compare your shared rounds with another player.';
  }
  const [a, b] = [login, rival].sort();
  const order = login === a ? ['a', 'b', 'tie'] : ['b', 'a', 'tie'];
  const fields = ['trivia', 'casino'].flatMap(game => order.map(result => [a, b, game, result].join(':')));
  const values = hasRedisStorage() ? await redisCommand(['HMGET', prefix + 'results', ...fields]) : fields.map(f => local.get(f));
  if (!Array.isArray(values)) throw new Error('Rivalry unavailable');
  const [tw, tl, , cw, cl, ct] = values.map(n => Number(n ?? 0));
  if (!tw && !tl && !cw && !cl && !ct) {
    return 'No shared results with @' + rival + ' yet. Both try !answer in the same trivia round or play at the same table.';
  }
  return 'vs @' + rival + ' • Trivia ' + tw + 'W ' + tl + 'L • Casino ' + cw + 'W ' + cl + 'L ' + ct + ' ties. Higher net chips in a shared round wins.';
}
