import { redisCommand, hasRedisStorage } from '@/lib/redis-rest';
import { STARTING_CHIPS, getPlayerChips, settlePlayerChips } from '@/lib/blackjack';
import { transcriptDate } from '@/lib/transcript';

const WINDOW_MS = 45 * 60_000;
export const BOUNTY_PRIZE = 100;
type Bounty = { day: string; ends: number; rounds: string[]; contributors: string[]; complete: boolean };
type Win = { username: string; round: string };

export function advanceBounty(state: Bounty, win: Win, now: number): Bounty {
  if (state.complete || now >= state.ends || state.rounds.includes(win.round)) return state;
  const rounds = [...state.rounds, win.round];
  const contributors = [...new Set([...state.contributors, win.username])];
  return { ...state, rounds, contributors, complete: rounds.length >= 5 && contributors.length >= 3 };
}

function describe(state: Bounty, now: number) {
  if (state.complete) return 'Bounty cleared! ' + state.contributors.map(name => '@' + name).join(', ') + ' earned 100 OG chips each.';
  if (now >= state.ends) return 'Time is up for today’s bounty. Type !elroybounty tomorrow for a fresh challenge.';
  return 'Crew bounty: win 5 trivia rounds with at least 3 different winners. ' +
    state.rounds.length + '/5 wins, ' + state.contributors.length + '/3 winners. ' +
    Math.ceil((state.ends - now) / 60_000) + ' min left. Type !trivia to start a round. Each contributor earns 100 OG chips if chat clears it.';
}

// Compare-and-set makes the final progress update and all payouts one Redis operation.
const save = `
if (redis.call('GET', KEYS[1]) or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', 172800)
for i=5,#ARGV do
  local user = ARGV[i]
  redis.call('HSETNX', KEYS[2], user, ARGV[3])
  local debt = tonumber(redis.call('HGET', KEYS[3], user) or '0')
  local collected = math.min(debt, tonumber(ARGV[4]))
  local balance = redis.call('HINCRBY', KEYS[2], user, tonumber(ARGV[4])-collected)
  if collected > 0 then redis.call('HINCRBY', KEYS[3], user, -collected) end
  redis.call('ZADD', KEYS[4], balance, user)
  redis.call('SADD', KEYS[5], user)
end
return 1`;
let memory: { key: string; state: Bounty } | undefined;

export async function updateBounty(win?: Win) {
  const now = Date.now();
  const day = transcriptDate(new Date(now));
  const key = 'elroy:bounty:current';
  const redis = hasRedisStorage();
  for (let attempt = 0; attempt < 6; attempt++) {
    const raw = redis ? await redisCommand(['GET', key]) : null;
    const saved: Bounty | undefined = typeof raw === 'string' ? JSON.parse(raw) : !redis ? memory?.state : undefined;
    const old = saved && (saved.day === day || (!saved.complete && now < saved.ends)) ? saved : undefined;
    if (!old && win) return null;
    const initial = old ?? { day, ends: now + WINDOW_MS, rounds: [], contributors: [], complete: false };
    const next = win ? advanceBounty(initial, win, now) : initial;
    if (next === old) return win ? null : describe(next, now);
    const winners = next.complete ? next.contributors : [];
    if (redis) {
      const success = await redisCommand(['EVAL', save, 5, key, 'elroy:bj:chips', 'elroy:bj:loan:debt',
        'elroy:bj:leaderboard', 'elroy:bj:played', raw ?? '', JSON.stringify(next), STARTING_CHIPS, BOUNTY_PRIZE, ...winners]);
      if (!Number(success)) continue;
    } else {
      memory = { key, state: next };
      for (const name of winners) await settlePlayerChips(name, name, await getPlayerChips(name) + BOUNTY_PRIZE);
    }
    return !win || next.complete ? describe(next, now) : null;
  }
  throw new Error('Bounty busy');
}
