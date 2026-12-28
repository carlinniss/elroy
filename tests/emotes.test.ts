import { afterEach, describe, expect, it, vi } from 'vitest';
import { emoteUses } from '@/lib/emote-tags';
import { countEmotes, emoteBoard } from '@/lib/emote-counts';
import { supportLine, withEmote } from '@/lib/elroy-emotes';
import { syncShow } from '@/lib/recognition';
import { parseChatCommand } from '@/lib/bot-commands';

const state = vi.hoisted(() => ({ tier: '', missing: false }));
vi.mock('@/lib/twitch', () => ({
  getBroadcasterLogin: () => 'channel', configuredChatLogin: () => 'examplebot',
  resolveTwitchChatTokenCandidates: async () => state.missing ? [] : [
    { userId: '1', login: 'channel', scopes: ['channel:read:subscriptions'] },
    { userId: '2', login: 'examplebot', scopes: [] },
  ],
  twitchGet: async (path: string) => path.startsWith('/subscriptions?')
    ? { data: state.tier ? [{ user_id: '2', tier: state.tier }] : [] }
    : { data: [{ name: 'channelLUL', tier: '1000', emote_type: 'subscriptions' },
      { name: 'channelLOL', tier: '3000', emote_type: 'subscriptions' },
      { name: 'channelHaha', tier: '1000', emote_type: 'bitstier' }] },
}));
afterEach(() => vi.useRealTimers());

describe('Twitch emote tracking', () => {
  it('counts every tagged occurrence once, avoids replay and keeps the starting date through rollover', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T18:00:00Z'));
    expect(parseChatCommand('!emotes')?.id).toBe('emotes');
    const hits = emoteUses('🔥 LUL LUL Kappa', { '1': ['2-4','6-8','2-4'], '2': ['10-14'], '3': ['44-47'] });
    expect(hits).toEqual([{ id: '1', name: 'LUL', count: 2 }, { id: '2', name: 'Kappa', count: 1 }]);
    expect(emoteUses('LUL')).toEqual([]);
    expect(await countEmotes('one',hits)).toBe(true);
    expect(await countEmotes('one',hits)).toBe(false);
    expect(await countEmotes('bad',[{id:'bad/id',name:'LUL',count:20}])).toBe(false);
    expect((await emoteBoard()).message).toContain('Emotes used since today • 3 total');
    vi.advanceTimersByTime(86400000);
    await countEmotes('two',hits);
    const board = await emoteBoard();
    expect(board.label).toBe('Emotes used since 2026-12-31');
    expect(board.total).toBe(6);
    expect(board.top[0]).toMatchObject({name:'LUL',count:4,first:'2026-12-31'});
  });

  it('requires verified access, respects tier and limits support reminders across shows', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-10T17:00:00Z'));
    let show = Date.now();
    const live = () => syncShow(true, show, false);
    await live();
    expect(await supportLine()).toBeUndefined();
    vi.advanceTimersByTime(1200000);
    await live();
    expect(await supportLine()).toContain('@examplebot');
    expect(await supportLine()).toBeUndefined();
    expect(await withEmote('That was funny!')).toBe('That was funny! LUL');
    vi.advanceTimersByTime(3600000);
    await live();
    expect(await supportLine()).toContain('Prime');
    vi.advanceTimersByTime(3600000);
    await live();
    expect(await supportLine()).toBeUndefined();
    show = Date.now();
    vi.advanceTimersByTime(3600000);
    await live();
    expect(await supportLine()).not.toContain('@examplebot');
    state.tier = '1000';
    vi.advanceTimersByTime(121000);
    expect(await withEmote('That was funny!')).toBe('That was funny! channelLUL');
    vi.advanceTimersByTime(8 * 86400000);
    show = Date.now() - 3600000;
    await live();
    expect(await supportLine()).toContain('Prime');
    state.missing = true;
    vi.advanceTimersByTime(8 * 86400000);
    show = Date.now() - 3600000;
    await live();
    expect(await supportLine()).not.toContain('@examplebot');
    expect(await withEmote('That was funny!')).toBe('That was funny! LUL');
  });
});
