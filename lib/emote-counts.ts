import type { EmoteUse } from '@/lib/emote-tags';
import { transcriptDate } from '@/lib/transcript';
import { hasRedisStorage, redisCommand, redisPipeline } from '@/lib/redis-rest';
import { isSafeToPost } from '@/lib/output-guard';
import { isOffensiveUsername } from '@/lib/offensive-username';

const prefix = 'elroy:emotes:';
const keys = ['start', 'counts', 'names', 'first', 'total'].map(k => prefix + k);
const local = new Map<string, EmoteUse & { first: string }>();
const messages = new Map<string, number>();
let start = '';
const countScript = [
  "if not redis.call('SET',KEYS[6],'1','NX','EX',3600) then return 0 end",
  "redis.call('SETNX', KEYS[1], ARGV[1])",
  "for i=2,#ARGV,3 do",
  " redis.call('ZINCRBY',KEYS[2],ARGV[i+2],ARGV[i])",
  " redis.call('HSET',KEYS[3],ARGV[i],ARGV[i+1])",
  " redis.call('HSETNX',KEYS[4],ARGV[i],ARGV[1])",
  " redis.call('INCRBY',KEYS[5],ARGV[i+2])",
  "end return 1",
].join('\n');

function valid(entry: EmoteUse) {
  return entry && typeof entry.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(entry.id)
    && typeof entry.name === 'string' && /^[^\s@\p{C}]{1,64}$/u.test(entry.name) && isSafeToPost(entry.name)
    && !isOffensiveUsername(entry.name) && Number.isInteger(entry.count) && entry.count > 0 && entry.count <= 500;
}

export async function countEmotes(messageId: string, entries: EmoteUse[]) {
  if (typeof messageId !== 'string' || !/^[\w-]{1,80}$/.test(messageId) || !Array.isArray(entries) || entries.length > 250) return false;
  const uses = entries.filter(valid);
  if (!uses.length || uses.reduce((n,e) => n + e.count, 0) > 500) return false;
  const day = transcriptDate();
  if (hasRedisStorage()) {
    return Number(await redisCommand(['EVAL', countScript, 6, ...keys, prefix + 'message:' + messageId, day,
      ...uses.flatMap(e => [e.id, e.name, e.count])])) === 1;
  }
  for (const [id, until] of messages) if (until <= Date.now()) messages.delete(id);
  if (messages.has(messageId)) return false;
  messages.set(messageId, Date.now() + 3600000);
  start ||= day;
  for (const item of uses) {
    const old = local.get(item.id);
    local.set(item.id, { ...item, count: (old?.count ?? 0) + item.count, first: old?.first ?? day });
  }
  return true;
}

export async function emoteBoard() {
  const day = transcriptDate();
  start ||= day;
  let since = start;
  let rows = [...local.values()].sort((a,b) => b.count - a.count || a.name.localeCompare(b.name));
  let total = rows.reduce((sum, row) => sum + row.count, 0);
  if (hasRedisStorage()) {
    const result = await redisPipeline([['SETNX',keys[0],day],['GET',keys[0]],['GET',keys[4]],['ZREVRANGE',keys[1],0,2,'WITHSCORES']]);
    if (!result || !Array.isArray(result[3])) throw Error('Emote board unavailable');
    since = String(result[1] || day);
    total = Number(result[2] ?? 0);
    rows = [];
    const values = result[3];
    const ids = values.filter((_,i) => i % 2 === 0);
    if (ids.length) {
      const meta = await redisPipeline([['HMGET', keys[2], ...ids], ['HMGET', keys[3], ...ids]]);
      if (meta && Array.isArray(meta[0]) && Array.isArray(meta[1])) {
        const [names, first] = meta;
        rows = ids.map((id,i) => ({ id, count: Number(values[2*i+1]), name: names[i], first: first[i] }));
      }
    }
  }
  const label = 'Emotes used since ' + (since === day ? 'today' : since);
  const top = rows.slice(0, 3);
  const message = label + ' • ' + total + ' total' + (top.length ? ' • ' + top.map(e => e.name + ' ×' + e.count +
    ' (since ' + (e.first === day ? 'today' : e.first) + ')').join(' · ') : '');
  return { label, total, top, message };
}
