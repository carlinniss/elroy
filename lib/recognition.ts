import { hasRedisStorage, redisCommand } from '@/lib/redis-rest';
import { transcriptDate } from '@/lib/transcript';
import { isOffensiveUsername } from '@/lib/offensive-username';
import { getBroadcasterLogin } from '@/lib/twitch';
import { recordMatch } from '@/lib/rivalries';
import type { FollowAge } from '@/lib/follow-tenure';
import { safeLabel } from '@/lib/crew-preferences';

const prefix = 'elroy:recognition:';
const showKey = prefix + 'show';
const profiles = prefix + 'profiles';
const memory = new Map<string, string>();
const claims = new Map<string, number>();

type Show = { start: number; previous: number; seen: number; ended?: boolean };
type Totals = Partial<Record<'visits' | 'early' | 'first' | 'late' | 'songs' | 'music' | 'wins' | 'answers' | 'correct'
  | 'bigWin' | 'comeback' | 'gap' | 'recovered' | 'casino' | 'closers' | 'gifts' | 'raids' | 'chat'
  | 'viewer' | 'lastChat' | 'longest' | 'og' | 'respect', number>>;
type Profile = {
  all: Totals; month: string; monthly: Totals; show: number; session: Totals;
  previousVisit?: Totals;
  weekly?: { start: string; totals: Totals };
  badges?: string[];
  firstChat?: number; lastVisit?: number; streak?: number;
  giftPair?: { at: number; unmatched: number };
  lastArtist?: string;
  lastPraise?: Praise;
  pendingArrival?: { firstTime: boolean; first: boolean; last?: number };
};
export type Activity =
  | { type: 'chat'; firstTime: boolean; first: boolean; follow: FollowAge | null; announce: boolean }
  | { type: 'respect'; reason: Praise }
  | { type: 'songs'; artist?: string }
  | { type: 'casino'; profit: number }
  | { type: 'win'; music: boolean; closer: boolean }
  | { type: 'answer'; correct: boolean }
  | { type: 'gift'; count: number; source: 'irc' | 'webhook' }
  | { type: 'raids' | 'late' | 'viewer' };

export type Award = { username: string; title: string; detail: string };

async function read(key: string, field?: string): Promise<string> {
  if (!hasRedisStorage()) return memory.get(field ? key + '/' + field : key) ?? '';
  const raw = await redisCommand(field ? ['HGET', key, field] : ['GET', key]);
  return typeof raw === 'string' ? raw : '';
}

export async function takeOnce(id: string, seconds: number) {
  const key = prefix + id;
  if (hasRedisStorage()) return await redisCommand(['SET', key, '1', 'NX', 'EX', seconds]) === 'OK';
  if ((claims.get(key) ?? 0) > Date.now()) return false;
  claims.set(key, Date.now() + seconds * 1000);
  return true;
}

async function currentShow(): Promise<Show | null> {
  const raw = await read(showKey);
  return raw ? JSON.parse(raw) : null;
}

export async function activeShowStart() {
  const show = await currentShow();
  return show && !show.ended && Date.now() - show.seen < 60_000 ? show.start : null;
}

async function rows(key: string): Promise<Array<[string, Totals]>> {
  const values = hasRedisStorage() ? await redisCommand(['HVALS', key])
    : [...memory].filter(([k]) => k.startsWith(key + '/')).map(([, value]) => value);
  return Array.isArray(values) ? values.map(value => JSON.parse(String(value))) : [];
}

const sessionKey = (start: number) => prefix + 'session:' + start;
const monthlyKey = (month: string) => prefix + 'month:' + month;
const monthOf = (at: number) => transcriptDate(new Date(at)).slice(0, 7);

const challenges = [
  { key: 'answers', target: 5, task: 'Use !answer in 5 trivia rounds', title: 'Quick Draw' },
  { key: 'songs', target: 3, task: 'Get 3 of your !sr requests played', title: 'Guest Selector' },
  { key: 'visits', target: 2, task: 'Chat in 2 different streams', title: 'Crew Regular' },
  { key: 'casino', target: 5, task: 'Finish 5 casino rounds', title: 'Table Captain' },
] as const;

export function challengeAt(now: number) {
  const monday = new Date(transcriptDate(new Date(now)));
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const week = Math.floor(monday.getTime() / 604800000);
  return { start: monday.toISOString().slice(0, 10), ...challenges[week % challenges.length] };
}

async function profileFor(login: string): Promise<Profile | null> {
  const raw = await read(profiles, login);
  return raw ? JSON.parse(raw) : null;
}

export async function weeklyProgress(login: string) {
  const challenge = challengeAt(Date.now());
  const profile = await profileFor(login);
  const count = profile?.weekly?.start === challenge.start ? profile.weekly.totals[challenge.key] ?? 0 : 0;
  const result = count >= challenge.target ? 'Earned ' + challenge.title + '!' : count + '/' + challenge.target + ' toward ' + challenge.title;
  return challenge.task + ' • ' + result + ' • New challenge Monday.';
}

function communityLeaders(participants: Array<[string, Totals]>) {
  const highest = participants.reduce((best, [, s]) => Math.max(best, s.respect ?? 0), 0);
  const names = participants.filter(([name, s]) => highest && s.respect === highest && validViewer(name)).map(([name]) => name).sort();
  return { highest, names };
}

export type CrewGoal = { points: number; unlocked: boolean; detail: string; mvpLead?: string };
export async function crewGoal(): Promise<CrewGoal> {
  const show = await currentShow();
  if (!show || show.ended || Date.now() - show.seen >= 120_000) {
    return { points: 0, unlocked: false, detail: 'The crew goal opens when the stream goes live.' };
  }
  const participants = await rows(sessionKey(show.start));
  let points = 0;
  for (const [, stats] of participants) {
    // A single person can contribute up to four points. More chat messages never help.
    points += Math.min(4, (stats.visits ?? 0) + (stats.answers ?? 0) + (stats.songs ?? 0) + (stats.casino ?? 0));
  }
  const unlocked = points >= 12;
  const detail = unlocked ? 'Double trivia points unlocked for the rest of this stream! Type !trivia to play.'
    : points + '/12 for double trivia points! Earn 1 for joining chat, each !answer round, song played or casino round. Max 4 per viewer.';
  const { names, highest } = communityLeaders(participants);
  const mvpLead = names.length ? 'MVP ' + (names.length > 1 ? 'tie' : 'leader') + ' · ' +
    names.slice(0, 3).map(n => '@' + n).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '') +
    ' · ' + highest + (highest === 1 ? ' vote' : ' votes') : undefined;
  return { points, unlocked, detail, mvpLead };
}

function add(stats: Totals, key: keyof Totals, amount = 1) {
  stats[key] = (stats[key] ?? 0) + amount;
}

function apply(stats: Totals, event: Activity, now: number, gifts: number) {
  switch (event.type) {
    case 'chat':
      add(stats, 'chat');
      stats.lastChat = now;
      if (event.follow?.years) stats.og = 1;
      break;
    case 'answer':
      add(stats, 'answers');
      if (event.correct) add(stats, 'correct');
      break;
    case 'win':
      add(stats, 'wins');
      if (event.music) add(stats, 'music');
      if (event.closer) add(stats, 'closers');
      break;
    case 'casino': {
      add(stats, 'casino');
      stats.bigWin = Math.max(stats.bigWin ?? 0, event.profit);
      // Measure only chips won back after a loss. Loans, transfers and bonus chips never count.
      const gap = stats.gap ?? 0;
      if (event.profit < 0) {
        stats.gap = gap - event.profit;
        stats.recovered = 0;
      } else if (gap > 0) {
        add(stats, 'recovered', Math.min(gap, event.profit));
        stats.comeback = Math.max(stats.comeback ?? 0, stats.recovered ?? 0);
        stats.gap = Math.max(0, gap - event.profit);
      }
      break;
    }
    case 'gift': add(stats, 'gifts', gifts); break;
    default: add(stats, event.type);
  }
}

// A gift bundle arrives as one webhook and individual IRC recipient notices.
// Match opposite reports in either order while retaining distinct gifts.
function unpairedGifts(profile: Profile, event: Activity, now: number) {
  if (event.type !== 'gift') return 0;
  const recent = profile.giftPair;
  const balance = recent && now - recent.at < 90_000 ? recent.unmatched : 0;
  const delta = event.source === 'irc' ? event.count : -event.count;
  profile.giftPair = { at: now, unmatched: balance + delta };
  return balance * delta < 0 ? Math.max(0, event.count - Math.abs(balance)) : event.count;
}

// Compare-and-set the viewer and both award indexes together. Replay protection
// belongs to the same write so simultaneous game and chat events cannot lose updates.
const commit = `
if ARGV[6] ~= '' and redis.call('EXISTS', KEYS[4]) == 1 then return -1 end
if (redis.call('HGET', KEYS[1], ARGV[1]) or '') ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
redis.call('HSET', KEYS[2], ARGV[1], ARGV[4])
redis.call('EXPIRE', KEYS[2], 7776000)
if ARGV[5] ~= '' then
  redis.call('HSET', KEYS[3], ARGV[1], ARGV[5])
  redis.call('EXPIRE', KEYS[3], 604800)
end
if ARGV[6] ~= '' then redis.call('SET', KEYS[4], '1', 'EX', ARGV[7]) end
return 1`;

function validViewer(login: string) {
  return /^[a-z0-9_]{1,25}$/.test(login) && login !== getBroadcasterLogin()
    && login !== process.env.TWITCH_BOT_USERNAME?.toLowerCase() && login !== 'ananonymousgifter' && !isOffensiveUsername(login);
}

const praise = {
  welcome: 'Thanks for making newcomers feel at home!',
  help: 'The crew noticed you helping out. Appreciate you!',
  fun: 'Thanks for keeping the room laughing!',
  crew: 'The crew appreciates you!',
};
type Praise = keyof typeof praise;

export async function visitsFor(login: string): Promise<number> {
  return (await profileFor(login))?.all.visits ?? 0;
}

export async function nominate(login: string, userId: string, input: string): Promise<{ detail?: string; card?: Award }> {
  const show = await currentShow();
  if (!show || show.ended || Date.now() - show.seen >= 60000) return { detail: 'Community MVP voting opens when the channel is live.' };
  if (!/^\d{1,24}$/.test(userId)) return {};
  const match = input.trim().toLowerCase().match(/^@?([a-z0-9_]{1,25})(?:\s+(help|fun|welcome))?$/);
  const target = match?.[1];
  if (!target || login === target || !validViewer(target)) return { detail: 'Try !respect @viewer for someone else in chat. Add help, fun or welcome if you like.' };
  const recipient = await profileFor(target);
  if (!recipient || recipient.show !== show.start || !recipient.session.visits) return { detail: 'Pick someone who has chatted this stream.' };
  const reason = (match?.[2] ?? 'crew') as Praise;
  const saved = await update(target, { type: 'respect', reason }, userId, show, Date.now());
  if (!saved) return { detail: 'You’ve already voted for this stream’s community MVP.' };
  return { card: { username: target, title: 'Community MVP nominee', detail: '@' + login + ' gave you respect! ' + praise[reason] } };
}

async function update(login: string, event: Activity, id: string, show: Show | null, now: number) {
  const month = monthOf(now);
  const challenge = challengeAt(now);
  // The nomination and voter lock commit together, even if simultaneous votes name different people.
  const dedupe = event.type === 'respect' ? prefix + 'nomination:' + show?.start + ':' + id
    : id ? prefix + 'event:' + login + ':' + event.type + ':' + id : '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const raw = await read(profiles, login);
    const p: Profile = raw ? JSON.parse(raw) : { all: {}, month, monthly: {}, show: 0, session: {} };
    if (p.month !== month) { p.month = month; p.monthly = {}; }
    if (show && p.show !== show.start) {
      if (p.session.visits) p.previousVisit = p.session;
      p.show = show.start;
      p.session = {};
      delete p.pendingArrival;
    }
    const totals = show ? [p.all, p.monthly, p.session] : [p.all, p.monthly];
    if (show) {
      if (p.weekly?.start !== challenge.start) p.weekly = { start: challenge.start, totals: {} };
      totals.push(p.weekly.totals);
    }
    const arrival = event.type === 'chat' && show && !p.session.visits;
    const previousChat = p.all.lastChat;
    if (arrival) {
      p.firstChat ??= now;
      p.streak = p.lastVisit === show.previous ? (p.streak ?? 0) + 1 : 1;
      p.lastVisit = show.start;
      for (const stats of totals) {
        add(stats, 'visits');
        stats.longest = Math.max(stats.longest ?? 0, p.streak);
        if (event.first) add(stats, 'first');
        if (now - show.start <= 600_000) add(stats, 'early');
      }
    }
    if (arrival) p.pendingArrival = { first: event.first, firstTime: event.firstTime, last: previousChat };
    const welcome = event.type === 'chat' && event.announce ? p.pendingArrival : undefined;
    if (welcome) delete p.pendingArrival;
    if (event.type === 'songs' && event.artist && safeLabel(event.artist)) p.lastArtist = event.artist;
    if (event.type === 'respect') p.lastPraise = event.reason;
    const gifts = unpairedGifts(p, event, now);
    for (const stats of totals) apply(stats, event, now, gifts);
    if (show && (p.weekly?.totals[challenge.key] ?? 0) >= challenge.target && !p.badges?.includes(challenge.title)) {
      p.badges = [...(p.badges ?? []), challenge.title];
    }
    const monthly = JSON.stringify([login, p.monthly]);
    const session = show ? JSON.stringify([login, p.session]) : '';
    if (hasRedisStorage()) {
      const result = Number(await redisCommand(['EVAL', commit, 4, profiles, monthlyKey(month), sessionKey(p.show), dedupe,
        login, raw, JSON.stringify(p), monthly, session, dedupe, event.type === 'respect' ? 604800 : 172800]));
      if (result === -1) return;
      if (!result) continue;
    } else {
      if (memory.get(profiles + '/' + login) !== (raw || undefined)) continue;
      if (dedupe && memory.has(dedupe)) return;
      if (dedupe) memory.set(dedupe, '1');
      memory.set(profiles + '/' + login, JSON.stringify(p));
      memory.set(monthlyKey(month) + '/' + login, monthly);
      if (show) memory.set(sessionKey(p.show) + '/' + login, session);
    }
    return { entrance: welcome && event.type === 'chat' ? entrance(login, p, { ...event, ...welcome }, now, welcome.last) : undefined };
  }
  throw new Error('Recognition update busy');
}

export async function recordActivity(username: string, event: Activity, id: string) {
  const login = username.toLowerCase();
  if (!validViewer(login)) return;
  try {
    const show = await currentShow();
    const live = show && !show.ended && Date.now() - show.seen < 120_000;
    if (!live && (event.type === 'songs' || event.type === 'chat')) return;
    return await update(login, event, id, live ? show : null, Date.now());
  } catch {
    // Recognition must never abort a payout, song handoff or webhook.
    console.warn('Could not record viewer activity', event.type);
  }
}

export async function recordCasinoRound(round: string, bets: { login: string; profit: number }[]) {
  const totals = new Map<string, number>();
  for (const bet of bets) {
    if (validViewer(bet.login)) totals.set(bet.login, (totals.get(bet.login) ?? 0) + bet.profit);
  }
  await Promise.all(Array.from(totals, ([login, profit]) => recordActivity(login, { type: 'casino', profit }, round)));
  await recordMatch('casino', round, totals).catch(() => console.warn('Casino rivalry update failed'));
}

export async function recordTriviaMatch(round: string, winner: string, guesses: unknown) {
  if (!Array.isArray(guesses) || !validViewer(winner)) return;
  const scores = new Map<string, number>();
  for (const name of guesses) {
    if (typeof name === 'string' && validViewer(name)) scores.set(name, 0);
  }
  scores.set(winner, 1);
  await recordMatch('trivia', round, scores).catch(() => console.warn('Trivia rivalry update failed'));
}

type Category = { title: string; key: keyof Totals | 'accuracy'; threshold: number; label: string };
const categories: Category[] = [
  { title: 'Resident DJ', key: 'songs', threshold: 3, label: 'requests played' },
  { title: 'Music Historian', key: 'music', threshold: 3, label: '90s music trivia wins' },
  { title: 'High Roller', key: 'bigWin', threshold: 500, label: 'chips won in a round' },
  { title: 'Comeback King', key: 'comeback', threshold: 100, label: 'chips won back' },
  { title: 'The Professor', key: 'accuracy', threshold: 70, label: '% trivia accuracy' },
  { title: 'The Closer', key: 'closers', threshold: 1, label: 'bounties closed' },
  { title: 'The Plug', key: 'gifts', threshold: 1, label: 'subs gifted' },
  { title: 'The Recruiter', key: 'raids', threshold: 1, label: 'raids brought in' },
  { title: 'Night Owl', key: 'late', threshold: 3, label: 'streams in the closing minutes' },
  { title: 'Early Bird', key: 'early', threshold: 3, label: 'early arrivals' },
  { title: 'Channel OG', key: 'og', threshold: 1, label: 'Channel OG' },
  { title: 'First In', key: 'first', threshold: 3, label: 'first chats' },
  { title: 'Regular', key: 'visits', threshold: 5, label: 'streams attended' },
  { title: 'On a Roll', key: 'longest', threshold: 3, label: 'streams in a row' },
  { title: 'Trivia Ace', key: 'wins', threshold: 5, label: 'trivia wins' },
  { title: 'Crowd Favorite', key: 'viewer', threshold: 1, label: 'Viewer of the Stream awards' },
];

function value(stats: Totals, key: Category['key']) {
  if (key !== 'accuracy') return stats[key] ?? 0;
  return stats.answers && stats.answers >= 5 ? 100 * (stats.correct ?? 0) / stats.answers : 0;
}
function describe(stats: Totals, category: Category) {
  const number = Math.round(value(stats, category.key));
  return number + (category.key === 'accuracy' ? '' : ' ') + category.label;
}
function earned(stats: Totals) {
  return categories.filter(c => value(stats, c.key) >= c.threshold);
}

// Lifetime counters only increase, so an induction survives season and weekly resets.
function honors(stats: Totals) {
  const titles: string[] = [];
  if ((stats.visits ?? 0) >= 50) titles.push('50 streams');
  if ((stats.wins ?? 0) >= 25) titles.push('25 trivia wins');
  if ((stats.songs ?? 0) >= 50) titles.push('50 requests played');
  if ((stats.closers ?? 0) >= 5) titles.push('5 bounties closed');
  if ((stats.viewer ?? 0) >= 5) titles.push('5 Viewer of the Stream awards');
  return titles;
}

export async function hallOfFame(page: number) {
  const entries = hasRedisStorage() ? await redisCommand(['HGETALL', profiles])
    : [...memory].filter(([key]) => key.startsWith(profiles + '/')).flatMap(([key, value]) => [key.slice(profiles.length + 1), value]);
  const members: string[] = [];
  if (Array.isArray(entries)) {
    for (let i = 0; i < entries.length; i += 2) {
      const name = String(entries[i]);
      const distinctions = honors(JSON.parse(String(entries[i + 1])).all);
      if (distinctions.length && validViewer(name)) members.push('@' + name + ' • ' + distinctions.join(', '));
    }
  }
  if (!members.length) return 'Hall of Fame • Earn a permanent spot with 50 streams, 25 trivia wins, 50 requests played, 5 bounty finishes or 5 Viewer of the Stream awards.';
  const pages = Math.ceil(members.length / 2);
  const index = Number.isInteger(page) && page >= 1 && page <= pages ? page : 1;
  const more = index < pages ? ' • Next: !elroyhall ' + (index + 1) : '';
  return 'Hall of Fame ' + index + '/' + pages + ' • ' + members.sort().slice(index * 2 - 2, index * 2).join(' | ') + more;
}

function recap(stats?: Totals) {
  if (!stats) return '';
  const highlights: string[] = [];
  if (stats.closers) highlights.push('closed a crew bounty');
  if (stats.wins) highlights.push('won ' + stats.wins + ' trivia round' + (stats.wins === 1 ? '' : 's'));
  if (stats.songs) highlights.push('got ' + stats.songs + ' request' + (stats.songs === 1 ? '' : 's') + ' played');
  if (stats.bigWin) highlights.push('won ' + stats.bigWin + ' chips in one round');
  if (stats.first) highlights.push('were first in chat');
  if (stats.early) highlights.push('joined in the first ten minutes');
  return highlights.length ? 'Last time you ' + highlights.slice(0, 2).join(' and ') + '!' : '';
}

function entrance(username: string, p: Profile, event: Extract<Activity, { type: 'chat' }>, now: number, last?: number) {
  const visits = p.all.visits ?? 1;
  const streak = p.streak ?? 1;
  const firstDay = transcriptDate(new Date(p.firstChat!));
  const today = transcriptDate(new Date(now));
  const years = Number(today.slice(0, 4)) - Number(firstDay.slice(0, 4));
  const titles = earned(p.all).filter(c => c.key !== 'og' || event.follow?.years);
  const lastTime = recap(p.previousVisit);
  const title = titles.length ? titles[(visits - 1) % titles.length] : undefined;
  const facts = [
    ...titles.filter(c => c.key !== 'og').map(c => describe(p.all, c)),
    ...(streak >= 2 ? [streak + ' streams in a row'] : []),
    ...(visits >= 2 ? [visits + ' streams with the crew'] : []),
  ];
  let detail = '';
  const chatAnniversary = years > 0 && today.slice(5) === firstDay.slice(5);
  const visitMilestone = [5, 10, 25, 50, 75].includes(visits) || visits % 100 === 0;
  const hasRecap = lastTime && visits % 2 === 0;
  const titlesForCard = [...titles.map(t => t.title), ...(p.badges ?? [])];
  const games = [['Trivia', p.all.answers ?? 0], ['Casino', p.all.casino ?? 0]] as const;
  const played = games.filter(([, count]) => count > 0).sort((a,b) => b[1] - a[1]);
  const daysAway = last ? Math.floor((Date.parse(today) - Date.parse(transcriptDate(new Date(last)))) / 86400000) : 0;
  const extra = { show: p.show, visits, titles: titlesForCard, mostPlayed: played[0]?.[0], lastArtist: p.lastArtist,
    special: event.firstTime || visits === 1 || daysAway >= 14 || chatAnniversary || visitMilestone,
    praise: p.lastPraise && praise[p.lastPraise] };
  if (!event.firstTime && daysAway >= 14) {
    return { ...extra, username, title: event.follow?.years ? 'Return of the OG' : 'Welcome back', key: 'welcome:return',
      detail: 'Good to see you again! It’s been ' + daysAway + ' days since we caught you in chat.' };
  }
  if (event.follow?.years && (visits === 1 || (title?.key === 'og' && !chatAnniversary && !visitMilestone && !hasRecap))) {
    const opener = event.firstTime ? 'First time in chat! Try !trivia to start a round. ' : '';
    return { ...extra, username, title: 'Channel OG', key: 'welcome:og',
      detail: opener + 'You’ve been following for ' + event.follow.tenure + ', since ' + event.follow.since.slice(0, 4) + '! Thanks for sticking with us.' };
  }
  if (event.firstTime) detail = 'First time in chat! Welcome to the crew. Type !trivia to start a round.';
  else if (chatAnniversary) detail = years + (years === 1 ? ' year' : ' years') + ' since your first recorded chat!';
  else if (visitMilestone) detail = 'That makes ' + visits + ' streams together!' + (visits === 5 ? ' Pick your entrance with !entrance vinyl, arcade or royal.' : '');
  else if (hasRecap) detail = 'Welcome back! ' + lastTime;
  else if (event.first) detail = 'First one in chat this stream!';
  else if (facts.length) detail = 'Welcome back! ' + facts[(visits - 1) % facts.length] + '.';
  return { ...extra, username, title: p.badges?.length && visits % 2 === 0 ? p.badges.at(-1)! : title?.title ?? 'Welcome',
    key: undefined, detail: detail || 'Glad you’re here! Type !trivia to start a round.' };
}

export async function goldenEligible(login: string, show: number) {
  if (!validViewer(login) || Date.now() - show < 15 * 60_000) return false;
  const raw = await read(profiles, login);
  if (!raw) return false;
  const profile = JSON.parse(raw) as Profile;
  return profile.show === show && (profile.session.chat ?? 0) >= 5;
}

export async function recordBook(login: string, titlesOnly = false) {
  const raw = await read(profiles, login);
  if (!raw) return 'Your record book starts when you join chat during a live stream.';
  const p = JSON.parse(raw) as Profile;
  const stats = p.all;
  const titles = [...earned(stats).map(c => c.title), ...(p.badges ?? [])];
  if (honors(stats).length) titles.push('Hall of Fame');
  if (titlesOnly) return titles.length ? 'Titles: ' + titles.join(' · ') : 'No titles yet. Join 3 streams in a row to earn On a Roll.';
  const show = await currentShow();
  const streak = show && p.lastVisit !== show.start && (show.ended || p.lastVisit !== show.previous) ? 0 : p.streak ?? 0;
  const parts = [
    (stats.visits ?? 0) + ' streams',
    'streak ' + streak + ' (best ' + (stats.longest ?? 0) + ')',
    'first in ' + (stats.first ?? 0) + ' · early ' + (stats.early ?? 0) + ' · late ' + (stats.late ?? 0),
    'requests played ' + (stats.songs ?? 0),
    'trivia wins ' + (stats.wins ?? 0) + ' (90s music ' + (stats.music ?? 0) + ')',
    stats.answers ? '!answer ' + (stats.correct ?? 0) + '/' + stats.answers + ' correct (' + Math.round(100 * (stats.correct ?? 0) / stats.answers) + '%)' : '',
    'bounties closed ' + (stats.closers ?? 0),
    stats.respect ? 'respect received ' + stats.respect : '',
    'best win ' + (stats.bigWin ?? 0) + ' · comeback ' + (stats.comeback ?? 0),
    'gifted subs ' + (stats.gifts ?? 0) + ' · raids ' + (stats.raids ?? 0),
    stats.viewer ? 'Viewer of the Stream ×' + stats.viewer : '',
    p.firstChat ? 'first recorded chat ' + transcriptDate(new Date(p.firstChat)) : '',
    titles.length ? '!elroyrecords titles' : '',
  ];
  return parts.filter(Boolean).join(' • ');
}

async function monthlyAwards(now: number) {
  const month = monthOf(now);
  const [y, m] = month.split('-').map(Number);
  const previous = new Date(Date.UTC(y, m - 2, 15)).toISOString().slice(0, 7);
  const entrants = await rows(monthlyKey(previous));
  const awards: Award[] = [];
  for (const category of categories) {
    if (category.key === 'og') continue;
    const winner = entrants.filter(([, stats]) => value(stats, category.key) > 0)
      .sort(([a, x], [b, y]) => value(y, category.key) - value(x, category.key) || a.localeCompare(b))[0];
    if (winner) awards.push({ username: winner[0], title: category.title, detail: describe(winner[1], category) });
  }
  return awards;
}

function participation(stats: Totals) {
  // Cap each category so high message volume or a large gift cannot buy the award.
  return Math.min(3, stats.chat ?? 0) + 2 * Number(Boolean(stats.answers || stats.wins))
    + 2 * Number(Boolean(stats.songs)) + 2 * Number(Boolean(stats.casino))
    + Number(Boolean(stats.early)) + Number(Boolean(stats.raids || stats.gifts));
}

async function finish(show: Show) {
  const participants = (await rows(sessionKey(show.start))).filter(([, stats]) => stats.visits);
  const late = participants.filter(([, stats]) => show.seen - show.start >= 1_200_000 && show.seen - (stats.lastChat ?? 0) <= 600_000);
  for (let i = 0; i < late.length; i += 10) {
    await Promise.all(late.slice(i, i + 10).map(([name]) => update(name, { type: 'late' }, String(show.start), null, show.seen)));
  }
  const leader = participants.sort(([a, x], [b, y]) => participation(y) - participation(x) || a.localeCompare(b))[0];
  if (!leader) return;
  const [username, stats] = leader;
  await update(username, { type: 'viewer' }, String(show.start), null, show.seen);
  const activities = ['chat'];
  if (stats.answers || stats.wins) activities.push('trivia');
  if (stats.songs) activities.push('music');
  if (stats.casino) activities.push('games');
  if (stats.raids || stats.gifts) activities.push('support');
  const { names, highest } = communityLeaders(participants);
  const mvp = highest && names.length ? { username: names[0], title: names.length > 1 ? 'Community MVPs' : 'Community MVP',
    detail: (names.length > 1 ? 'Tied with ' + names.slice(1, 4).map(n => '@' + n).join(', ') + (names.length > 4 ? ' and ' + (names.length - 4) + ' more' : '') + '! ' : '') +
      highest + (highest === 1 ? ' nomination' : ' nominations') + ' from the crew. Thanks for making this stream special!' } : undefined;
  return { winner: { username, title: 'Viewer of the Stream', detail: 'Thanks for showing up for ' + activities.join(' + ') + '!' }, mvp };
}

export async function syncShow(live: boolean, startedAt: number, announce: boolean) {
  const now = Date.now();
  const old = await currentShow();
  const same = old && (startedAt ? old.start === startedAt : !old.ended && now - old.seen < 120_000);
  if (!live && (!old || old.ended)) return {};
  const show: Show = live
    ? { start: same ? old.start : startedAt || now, previous: same ? old.previous : old?.start ?? 0, seen: now }
    : { ...old!, ended: true };
  const winner = old && !old.ended && (!live || !same) ? await finish(old) : undefined;
  if (hasRedisStorage()) await redisCommand(['SET', showKey, JSON.stringify(show)]);
  else memory.set(showKey, JSON.stringify(show));
  if (!live && winner && announce && await takeOnce('winner:' + show.start, 604800)) return winner;
  if (live && announce && now - show.start >= 60_000 && await takeOnce('awards:' + monthOf(now), 3_456_000)) {
    const awards = await monthlyAwards(now);
    if (awards.length) return { awards };
  }
  return {};
}

export async function attend(username: string, firstTime: boolean, follow: FollowAge | null | Promise<FollowAge | null> = null, announce = true) {
  const show = await currentShow();
  if (!show || show.ended || Date.now() - show.seen >= 120_000 || !validViewer(username)) return;
  const first = await takeOnce('first:' + show.start, 604800);
  const saved = await update(username, { type: 'chat', firstTime, first, follow: await follow, announce }, '', show, Date.now());
  return saved?.entrance;
}
