import { activeShowStart, takeOnce } from '@/lib/recognition';
import { configuredChatLogin, getBroadcasterLogin, resolveTwitchChatTokenCandidates, twitchGet } from '@/lib/twitch';
import { isSafeToPost } from '@/lib/output-guard';
import { isOffensiveUsername } from '@/lib/offensive-username';

type ChannelEmote = { name: string; tier: string; emote_type: string };
type Access = { bot: string; subscribed: boolean | null; names: string[] };
const unknown: Access = { bot: '', subscribed: null, names: [] };
let cached: { until: number; value: Promise<Access> } | undefined;

async function access(): Promise<Access> {
  const accounts = await resolveTwitchChatTokenCandidates();
  const channel = accounts.find(a => a.login.toLowerCase() === getBroadcasterLogin() && a.scopes.includes('channel:read:subscriptions'));
  const bot = accounts.find(a => a.login.toLowerCase() === configuredChatLogin());
  if (!channel || !bot || channel.userId === bot.userId) return unknown;
  const get = (path: string) => twitchGet(path, channel.token, channel.clientId);
  const [subs, icons] = await Promise.all([
    get('/subscriptions?broadcaster_id=' + channel.userId + '&user_id=' + bot.userId),
    get('/chat/emotes?broadcaster_id=' + channel.userId),
  ]);
  if (!Array.isArray(subs?.data) || !Array.isArray(icons?.data)) return unknown;
  const sub = subs.data.find((s: { user_id: string }) => s.user_id === bot.userId);
  if (!sub && subs.data.length) return unknown;
  const names = (icons.data as ChannelEmote[]).filter(e => e.emote_type === 'subscriptions' &&
    ['1000','2000','3000'].includes(e.tier) && Number(e.tier) <= Number(sub?.tier ?? 1000) &&
    /^[a-z0-9_]{2,50}$/i.test(e.name) && isSafeToPost(e.name) && !isOffensiveUsername(e.name)).map(e => e.name);
  return { bot: bot.login, subscribed: Boolean(sub), names };
}

function available() {
  if (!cached || Date.now() >= cached.until) {
    const timeout = new Promise<Access>(resolve => setTimeout(() => resolve(unknown), 2000));
    cached = { until: Date.now() + 120000, value: Promise.race([access().catch(() => unknown), timeout]) };
  }
  return cached.value;
}

export async function withEmote(text: string) {
  if (text.length > 415 || /\b(?:LUL|Kappa|PogChamp|TwitchUnity|SeemsGood|HeyGuys)\b/.test(text)) return text;
  const info = await available();
  const sub = info.subscribed && info.names.length ? info.names : [];
  if (sub.some(code => text.split(/\s+/).includes(code))) return text;
  const laugh = /\b(lol|haha|funny|laugh|joke|wild|hilarious)\b/i.test(text);
  const hype = /\b(win|won|winner|hype|congrats|clutch|let’s go)\b/i.test(text);
  const global = laugh ? 'LUL' : hype ? 'PogChamp' : /\b(love|crew|welcome)\b/i.test(text) ? 'TwitchUnity' : 'SeemsGood';
  const fit = sub.filter(code => (laugh ? /lol|lul|haha|laugh/i : hype ? /hype|pog|win|gg/i : /love|heart|hey|hi|good|yes/i).test(code));
  const pool = fit.length ? fit : sub;
  return text + ' ' + (pool.length ? pool[Math.floor(Math.random() * pool.length)] : global);
}

// Called only inside an existing optional chat slot. Keep limits through reconnects.
export async function supportLine() {
  const show = await activeShowStart();
  if (!show || Date.now() - show < 20 * 60_000) return;
  if (!await takeOnce('support:hour', 3600)) return;
  const first = await takeOnce('support:first:' + show, 604800);
  if (!first && !await takeOnce('support:second:' + show, 604800)) return;
  const info = await available();
  if (info.subscribed === false && info.names.length && await takeOnce('support:bot', 604800)) {
    return 'If anyone feels like gifting @' + info.bot + ' a sub, I’d love to use the channel emotes with y’all. No pressure, I’m happy to be here! TwitchUnity';
  }
  return first
    ? 'Got a Prime sub available? If you’re enjoying the stream, consider using it here. Just hanging out helps too! TwitchUnity'
    : 'Big love to the gifters! If you’d like to support the stream, you can use an available Prime sub or gift a sub to the crew. Thanks for being here either way! TwitchUnity';
}
