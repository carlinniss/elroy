import { followAge } from '@/lib/follow-tenure';
import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import { transcriptDate } from '@/lib/transcript';
import { getFollowInfo } from '@/lib/twitch-mod';
import { getViewerScores } from '@/lib/viewer-ranks';
import { attend, takeOnce } from '@/lib/recognition';

export type Spotlight = { username: string; detail: string; title?: string; quiet?: boolean };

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
if redis.call('EXISTS', KEYS[1], KEYS[3]) > 0 then return 0 end
if tonumber(redis.call('GET', KEYS[2]) or '0') >= 2 then return 0 end
redis.call('SET', KEYS[1], '1', 'EX', 450)
redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], 172800)
redis.call('SET', KEYS[3], '1', 'EX', 3456000)
return 1`;
const localClaims = new Map<string, number>();
async function claimSpotlight(username: string, day: string, milestone: string) {
  const prefix = 'elroy:spotlight:';
  const keys = [prefix + 'channel', prefix + day + ':' + username, prefix + username + ':' + milestone];
  if (hasRedisStorage()) return Number(await redisCommand(['EVAL', claim, 3, ...keys])) === 1;
  const now = Date.now();
  for (const [key, until] of localClaims) if (until <= now) localClaims.delete(key);
  if (localClaims.has(keys[1])) keys[1] += ':second';
  if (keys.some(key => localClaims.has(key))) return false;
  const seconds = [450, 172800, 3456000];
  keys.forEach((key, i) => localClaims.set(key, now + seconds[i] * 1000));
  return true;
}

// Check once per active viewer each channel day. Keep a pending anniversary
// available for a later message if someone else just had a shoutout.
let cacheDay = '';
const anniversaries = new Map<string, string | null>();
const og = new Set<string>();
const featured = new Map<string, Set<string>>();
export async function automaticSpotlight(username: string, userId: string | undefined, scores: { chat: number; regulars: number }, firstTime = false, announce = true): Promise<Spotlight | null> {
  const day = transcriptDate();
  if (day !== cacheDay) {
    anniversaries.clear();
    og.clear();
    featured.clear();
    cacheDay = day;
  }
  const followCheck = async () => {
    if (anniversaries.has(username)) return og.has(username);
    const follow = await getFollowInfo(username, userId);
    const age = follow && followAge(follow.followed_at);
    anniversaries.set(username, age?.milestone ?? null);
    if (age && age.tenure.includes('year')) og.add(username);
    return og.has(username);
  };
  const checked = followCheck();
  const entrance = await attend(username, firstTime, checked);
  await checked;
  const seen = featured.get(username) ?? new Set<string>();
  if (!announce || seen.size >= 2) return null;
  const anniversary = anniversaries.get(username);
  let detail: string;
  let key: string;
  if (anniversary && !seen.has('follow:' + anniversary)) {
    detail = anniversary + ' following the channel! Thanks for sticking with us.';
    key = 'follow:' + anniversary;
  } else if ([5, 10, 15, 20, 25, 30].includes(scores.regulars) && !seen.has(day.slice(0, 7) + ':days:' + scores.regulars)) {
    detail = scores.regulars + ' days in chat this month! Thanks for showing up for the crew.';
    key = day.slice(0, 7) + ':days:' + scores.regulars;
  } else if ([100, 250, 500, 1000].includes(scores.chat)) {
    detail = scores.chat + ' chat points this month! Appreciate you keeping the conversation going.';
    key = day.slice(0, 7) + ':chat:' + scores.chat;
  } else if (entrance) {
    detail = entrance.detail;
    key = 'welcome:' + detail;
  } else {
    return null;
  }
  const card = { username, detail, title: entrance?.title };
  if (!await claimSpotlight(username, day, key)) {
    if (entrance && await takeOnce('quiet-card', 120)) return { ...card, quiet: true };
    return null;
  }
  seen.add(key);
  featured.set(username, seen);
  return card;
}
