import { followAge } from '@/lib/follow-tenure';
import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import { transcriptDate } from '@/lib/transcript';
import { getFollowInfo } from '@/lib/twitch-mod';
import { getViewerScores } from '@/lib/viewer-ranks';

export type Spotlight = { username: string; detail: string };

export async function viewerStats(username: string): Promise<Spotlight> {
  const [scores, follow] = await Promise.all([getViewerScores(username), getFollowInfo(username)]);
  const age = follow && followAge(follow.followed_at);
  const details = [];
  if (age) details.push('Following for ' + age.tenure + ' (since ' + age.since + ')');
  if (scores.chat || scores.regulars || scores.trivia) {
    const days = scores.regulars + (scores.regulars === 1 ? ' day in chat' : ' days in chat');
    details.push('This month: ' + days + ' · Chat points ' + scores.chat + ' · Trivia points ' + scores.trivia);
  }
  return { username, detail: details.join(' • ') };
}

// Claim all three limits together so two OBS sources cannot congratulate the same viewer twice.
const claim = `
if redis.call('EXISTS', KEYS[1], KEYS[2], KEYS[3]) > 0 then return 0 end
redis.call('SET', KEYS[1], '1', 'EX', 300)
redis.call('SET', KEYS[2], '1', 'EX', 172800)
redis.call('SET', KEYS[3], '1', 'EX', 3456000)
return 1`;
const localClaims = new Map<string, number>();
async function claimSpotlight(username: string, day: string, milestone: string) {
  const prefix = 'elroy:spotlight:';
  const keys = [prefix + 'channel', prefix + day + ':' + username, prefix + username + ':' + milestone];
  if (hasRedisStorage()) return Number(await redisCommand(['EVAL', claim, 3, ...keys])) === 1;
  const now = Date.now();
  for (const [key, until] of localClaims) if (until <= now) localClaims.delete(key);
  if (keys.some(key => localClaims.has(key))) return false;
  const seconds = [300, 172800, 3456000];
  keys.forEach((key, i) => localClaims.set(key, now + seconds[i] * 1000));
  return true;
}

// Check once per active viewer each channel day. Keep a pending anniversary
// available for a later message if someone else just had a shoutout.
let cacheDay = '';
const anniversaries = new Map<string, string | null>();
const featured = new Set<string>();
export async function automaticSpotlight(username: string, userId: string | undefined, scores: { chat: number; regulars: number }): Promise<Spotlight | null> {
  const day = transcriptDate();
  if (day !== cacheDay) {
    anniversaries.clear();
    featured.clear();
    cacheDay = day;
  }
  if (featured.has(username)) return null;
  if (!anniversaries.has(username)) {
    const follow = await getFollowInfo(username, userId);
    anniversaries.set(username, follow ? followAge(follow.followed_at)?.milestone ?? null : null);
  }
  const anniversary = anniversaries.get(username);
  let detail: string;
  let key: string;
  if (anniversary) {
    detail = anniversary + ' following the channel! Thanks for sticking with us.';
    key = 'follow:' + anniversary;
  } else if ([5, 10, 15, 20, 25, 30].includes(scores.regulars)) {
    detail = scores.regulars + ' days in chat this month! Thanks for showing up for the crew.';
    key = day.slice(0, 7) + ':days:' + scores.regulars;
  } else if ([100, 250, 500, 1000].includes(scores.chat)) {
    detail = scores.chat + ' chat points this month! Appreciate you keeping the conversation going.';
    key = day.slice(0, 7) + ':chat:' + scores.chat;
  } else {
    return null;
  }
  if (!await claimSpotlight(username, day, key)) return null;
  featured.add(username);
  return { username, detail };
}
