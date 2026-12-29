import { followAge, type FollowAge } from '@/lib/follow-tenure';
import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import { transcriptDate } from '@/lib/transcript';
import { getFollowInfo } from '@/lib/twitch-mod';
import { getViewerScores } from '@/lib/viewer-ranks';
import { attend, takeOnce } from '@/lib/recognition';
import { birthdayToday, entrances, preferences } from '@/lib/crew-preferences';
import { reunion } from '@/lib/rivalries';

export type Spotlight = {
  username: string; detail: string; title?: string; quiet?: boolean;
  nickname?: string; loyalty?: number; tenure?: string; game?: string; titles?: string[];
  signature?: string; celebration?: 'birthday' | 'anniversary';
};

export function loyaltyBadge(years: number) {
  return years > 0 ? years : undefined;
}

export async function viewerStats(username: string): Promise<Spotlight> {
  const [scores, follow] = await Promise.all([getViewerScores(username), getFollowInfo(username)]);
  const age = follow && followAge(follow.followed_at);
  const details = [];
  if (age) details.push('Following for ' + age.tenure + ' (since ' + age.since + ')');
  if (scores.chat || scores.regulars || scores.trivia) {
    const days = scores.regulars + (scores.regulars === 1 ? ' day in chat' : ' days in chat');
    details.push('All time · ' + days + ' · Chat points ' + scores.chat + ' · Trivia points ' + scores.trivia);
  }
  return { username, detail: details.join(' • '), loyalty: age ? loyaltyBadge(age.years) : undefined, tenure: age?.tenure };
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

// Share pending reads, but cache the timestamp so the duration keeps advancing.
// A viewer may follow after their first message, or Twitch may briefly be down.
let cacheDay = '';
const followDates = new Map<string, { until: number; result: ReturnType<typeof getFollowInfo> }>();
async function currentAge(username: string, userId?: string) {
  const key = userId && /^\d+$/.test(userId) ? 'id:' + userId : 'login:' + username;
  let cached = followDates.get(key);
  if (!cached || cached.until <= Date.now()) {
    cached = { until: Date.now() + 15 * 60_000, result: getFollowInfo(username, userId) };
    followDates.set(key, cached);
  }
  const follow = await cached.result;
  const age = follow && followAge(follow.followed_at);
  if (!age) cached.until = Math.min(cached.until, Date.now() + 60_000);
  return age;
}
const featured = new Map<string, Set<string>>();
const arrivals = new Map<string, { show: number; at: number }>();

async function welcomeCard(entry: NonNullable<Awaited<ReturnType<typeof attend>>>, age: FollowAge | null, userId?: string) {
  const { username, show, visits, special } = entry;
  const now = Date.now();
  const recent: string[] = [];
  for (const [name, visit] of arrivals) {
    if (visit.show !== show || now - visit.at > 20 * 60_000) arrivals.delete(name);
    else recent.push(name);
  }
  arrivals.set(username, { show, at: now });
  const [prefs, pair] = await Promise.all([
    preferences(userId),
    special ? undefined : reunion(username, recent.reverse()).catch(() => undefined),
  ]);
  const card: Spotlight = {
    username, title: entry.title, detail: entry.detail, nickname: prefs.nickname,
    game: prefs.game ? 'Favorite · ' + prefs.game : entry.mostPlayed && 'Most played · ' + entry.mostPlayed,
    titles: entry.titles.filter(title => title !== entry.title).slice(-2),
    signature: visits >= 5 && prefs.entrance ? entrances[prefs.entrance] : undefined,
    loyalty: age ? loyaltyBadge(age.years) : undefined, tenure: age?.tenure,
  };
  let key = entry.key ?? 'welcome:' + entry.detail;
  if (!special && pair && await takeOnce('reunion:' + show + ':' + [username, pair.name].sort().join(':'), 604800)) {
    card.title = 'Rematch?';
    card.detail = 'You and @' + pair.name + ' both checked in! Ready for another ' +
      (pair.game === 'trivia' ? 'trivia round? Type !trivia.' : 'game at the tables? Type !bj.');
    key = 'reunion:' + pair.name;
  } else if (!special) {
    const memories = [
      prefs.artist && 'Still spinning ' + prefs.artist + '? Good to have you back!',
      prefs.game && 'How’s ' + prefs.game + ' treating you lately?',
      entry.lastArtist && 'I remember your ' + entry.lastArtist + ' request. Glad you’re back!',
      entry.praise,
    ].filter((m): m is string => !!m);
    // Rotate with regular visit cards so one memory doesn't become a catchphrase.
    const memory = memories[(visits - 2) % (memories.length + 1)];
    if (memory) {
      card.detail = memory;
      key = 'callback:' + memory;
    }
  }
  if (prefs.nickname) card.detail = prefs.nickname + '! ' + card.detail;
  return { card, key, birthday: birthdayToday(prefs.birthday) };
}
export async function automaticSpotlight(username: string, userId: string | undefined, scores: { chat: number; regulars: number }, firstTime = false, announce = true): Promise<Spotlight | null> {
  const day = transcriptDate();
  if (day !== cacheDay) {
    followDates.clear();
    featured.clear();
    cacheDay = day;
  }
  const checked = currentAge(username, userId);
  const entrance = await attend(username, firstTime, checked, announce);
  const age = await checked;
  const seen = featured.get(username) ?? new Set<string>();
  if (!announce || seen.size >= 2) return null;
  const welcome = entrance && await welcomeCard(entrance, age, userId);
  const anniversary = age?.milestone;
  const card: Spotlight = welcome?.card ?? { username, detail: '' };
  let key: string;
  const birthdayKey = 'birthday:' + day.slice(0, 4);
  const anniversaryKey = 'follow:' + anniversary;
  if (welcome?.birthday && !seen.has(birthdayKey) && await takeOnce(birthdayKey + ':' + userId, 34560000)) {
    card.title = 'Birthday crew';
    card.celebration = 'birthday';
    card.detail = 'Happy birthday' + (card.nickname ? ', ' + card.nickname : '') + '! ' +
      (anniversary ? age.tenure + ' following the channel, too! ' : '') + 'Glad we get to celebrate with you!';
    if (anniversary) seen.add(anniversaryKey);
    key = birthdayKey;
  } else if (anniversary && !seen.has(anniversaryKey)) {
    card.title = age.years && age.tenure === anniversary ? 'Happy follow anniversary!' : 'Follow milestone';
    card.celebration = 'anniversary';
    card.loyalty = loyaltyBadge(age.years);
    card.detail = age.tenure + ' following the channel since ' + age.since + '! Thanks for sticking with us.';
    key = anniversaryKey;
  } else if (([5, 10, 15, 20, 25, 30, 50, 75, 100, 200, 365].includes(scores.regulars) || scores.regulars >= 400 && scores.regulars % 100 === 0) && !seen.has('all:days:' + scores.regulars)) {
    card.detail = scores.regulars + ' days in chat all time! Thanks for showing up for the crew.';
    key = 'all:days:' + scores.regulars;
  } else if (([100, 250, 500].includes(scores.chat) || scores.chat >= 1000 && scores.chat % 1000 === 0)) {
    card.detail = scores.chat + ' chat points all time! Appreciate you keeping the conversation going.';
    key = 'all:chat:' + scores.chat;
  } else if (welcome) {
    key = welcome.key;
  } else {
    return null;
  }
  if (seen.has(key)) return null;
  const quiet = !await claimSpotlight(username, day, key);
  if (quiet && (!welcome || (!card.celebration && !await takeOnce('quiet-card', 120)))) return null;
  seen.add(key);
  featured.set(username, seen);
  return quiet ? { ...card, quiet: true } : card;
}
