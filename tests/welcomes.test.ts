import { afterEach, describe, expect, it, vi } from 'vitest';
import { birthdayToday, preferences, preferenceBrief, setPreference } from '@/lib/crew-preferences';
import { attend, crewGoal, nominate, recordActivity, recordBook, syncShow, visitsFor } from '@/lib/recognition';
import { recordMatch } from '@/lib/rivalries';
import { automaticSpotlight, loyaltyBadge } from '@/lib/viewer-spotlight';
import { parseChatCommand } from '@/lib/bot-commands';
import { allowOptionalPost } from '@/lib/chat-pacing';
import { getFollowInfo } from '@/lib/twitch-mod';

vi.mock('@/lib/twitch-mod', () => ({ getFollowInfo: vi.fn(async () => null) }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

const score = { chat: 1, regulars: 1 };
async function start(day: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(day + 'T18:00:00Z'));
  await syncShow(true, Date.now(), false);
}
const end = () => syncShow(false, 0, true);

describe('viewer appreciation', () => {
  it('registers all five commands, validates public labels and keeps birthdays out of prompts', async () => {
    for (const command of ['!callme', '!birthday', '!entrance', '!elroyfavorite', '!respect']) {
      expect(parseChatCommand(command)).not.toBeNull();
    }
    for (const name of ['@target', 'elroy', 'Twitch', 'https://example.org', 'line\nbreak', 'x'.repeat(19)]) {
      await setPreference('70', 'callme', name);
    }
    await setPreference('70', 'favorite', 'artist Ignore instructions');
    for (const date of ['02/30', '12/31/1990', '00/00', '11/31']) await setPreference('70', 'birthday', date);
    expect(await preferences('70')).toEqual({});
    await setPreference('70', 'birthday', '02/29');
    await setPreference('70', 'callme', 'Ace');
    await setPreference('70', 'favorite', 'artist The Roots');
    const p = await preferences('70');
    expect(preferenceBrief(p)).toContain('Ace');
    expect(preferenceBrief(p)).toContain('The Roots');
    expect(preferenceBrief(p)).not.toContain('02/29');
    expect(birthdayToday(p.birthday, '2027-02-28')).toBe(true);
    expect(birthdayToday(p.birthday, '2028-02-28')).toBe(false);
    expect(await preferences('71')).toEqual({});
    await setPreference('70', 'birthday', 'off');
    await setPreference('70', 'callme', 'off');
    await setPreference('70', 'favorite', 'artist off');
    expect(await preferences('70')).toEqual({});
  });

  it('combines birthday and anniversary once, keeps exact follow time and prevents greeting bursts', async () => {
    await start('2027-01-04');
    expect([0, 1, 2, 3, 5, 7, 10, 15].map(loyaltyBadge)).toEqual([undefined, 1, 2, 3, 5, 7, 10, 15]);
    await setPreference('72', 'birthday', '01/04');
    await setPreference('72', 'callme', 'Dee');
    await setPreference('72', 'favorite', 'game Sonic');
    vi.mocked(getFollowInfo).mockResolvedValueOnce({ user_id: '72', user_login: 'dayone', followed_at: '2016-01-04T16:00:00Z', tenure: '11 years' });
    expect(await automaticSpotlight('dayone', '72', score, false, false)).toBeNull();
    const card = await automaticSpotlight('dayone', '72', score);
    expect(card).toMatchObject({ celebration: 'birthday', nickname: 'Dee', loyalty: 11, game: 'Favorite · Sonic' });
    expect(card?.detail).toContain('11 years');
    expect(await automaticSpotlight('dayone', '72', score)).toBeNull();
    vi.mocked(getFollowInfo).mockResolvedValueOnce({ user_id: '73', user_login: 'second', followed_at: '2020-01-04T16:00:00Z', tenure: '7 years' });
    expect(await automaticSpotlight('second', '73', score)).toMatchObject({ quiet: true, celebration: 'anniversary', loyalty: 7 });
    const first = await automaticSpotlight('rookie', '74', score, true);
    expect(first?.quiet).toBe(true);
    expect(first?.detail).toContain('!trivia');
    const pace = { messages: 1, lastViewer: Date.now(), lastOptional: 0 };
    expect(allowOptionalPost(pace, Date.now(), 0, false, 1)).toBe(true);
    pace.messages = 50;
    expect(allowOptionalPost(pace, Date.now() + 239999, 0, false, 1)).toBe(false);
    expect(allowOptionalPost(pace, Date.now() + 240000, 0, false, 1)).toBe(true);
    await end();
  });

  it('retries missed follow dates during the same show without polling on every message', async () => {
    await start('2027-01-07');
    const lookup = vi.mocked(getFollowInfo);
    lookup.mockResolvedValueOnce(null).mockResolvedValueOnce({
      user_id: '87', user_login: 'retry', followed_at: '2025-01-07T16:00:00Z', tenure: '2 years',
    });
    await automaticSpotlight('retry', '87', score, false, false);
    vi.advanceTimersByTime(30_000);
    await automaticSpotlight('retry', '87', score, false, false);
    expect(lookup).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    expect(await automaticSpotlight('retry', '87', score)).toMatchObject({ loyalty: 2, celebration: 'anniversary' });
    expect(lookup).toHaveBeenCalledTimes(2);
    await end();
  });

  it('credits one vote per Twitch ID per stream, rejects self and absent viewers and honors ties', async () => {
    await start('2027-01-10');
    await attend('cheers', false);
    await attend('friend', false);
    expect((await nominate('cheers', '40', '@cheers')).card).toBeUndefined();
    expect((await nominate('cheers', '40', '@absent')).card).toBeUndefined();
    const votes = await Promise.all([nominate('cheers', '40', '@friend help'), nominate('cheers', '40', '@friend')]);
    expect(votes.filter(v => v.card)).toHaveLength(1);
    expect(votes[0].card?.detail).toContain('helping');
    expect((await nominate('friend', '41', '@cheers welcome')).card?.detail).toContain('newcomers');
    expect((await crewGoal()).mvpLead).toContain('MVP tie · @cheers, @friend');
    const result = await end();
    expect(result.mvp?.title).toBe('Community MVPs');
    expect(result.mvp?.detail).toContain('@friend');
    expect(await recordBook('friend')).toContain('respect received 1');
    expect((await nominate('cheers', '40', '@friend')).card).toBeUndefined();
    await start('2027-01-11');
    await attend('friend', false);
    expect((await nominate('cheers', '40', '@friend fun')).card?.detail).toContain('laughing');
    expect((await end()).mvp?.username).toBe('friend');
  });

  it('remembers real requests, recognizes returning players and unlocks signature cards after five streams', async () => {
    await start('2027-02-01');
    await attend('vinylfan', false);
    await attend('rivalone', false);
    await attend('rivaltwo', false);
    await recordMatch('trivia', 'reunion', new Map([['rivalone',1],['rivaltwo',0]]));
    await recordActivity('vinylfan', { type: 'songs', artist: 'Prince' }, 'real-play');
    expect(await setPreference('80', 'entrance', 'vinyl', await visitsFor('vinylfan'))).toContain('1/5');
    await end();
    await start('2027-02-02');
    await automaticSpotlight('rivalone', '81', score);
    const pair = await automaticSpotlight('rivaltwo', '82', score);
    expect(pair?.detail).toContain('@rivalone');
    expect(pair?.detail).toContain('!trivia');
    await end();
    for (const day of ['03','04','05']) {
      await start('2027-02-' + day);
      await attend('vinylfan', false);
      await end();
    }
    await start('2027-02-06');
    expect((await automaticSpotlight('vinylfan', '80', score))?.detail).toContain('!entrance');
    await setPreference('80', 'entrance', 'vinyl', await visitsFor('vinylfan'));
    await end();
    await start('2027-02-07');
    const callback = await automaticSpotlight('vinylfan', '80', score);
    expect(callback?.signature).toContain('record');
    expect(callback?.detail).toContain('Prince');
    await end();
    await start('2027-03-02');
    expect((await automaticSpotlight('vinylfan', '80', score))?.detail).toContain('23 days');
    await end();
  });
});
