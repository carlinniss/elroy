import { afterEach, describe, expect, it, vi } from 'vitest';
import { attend, recordActivity, recordBook, recordCasinoRound, syncShow } from '@/lib/recognition';
import { automaticSpotlight } from '@/lib/viewer-spotlight';
import { followAge } from '@/lib/follow-tenure';
import { parseChatCommand } from '@/lib/bot-commands';

vi.mock('@/lib/twitch-mod', () => ({ getFollowInfo: async () => null }));
afterEach(() => vi.useRealTimers());

describe('viewer recognition', () => {
  it('tracks real streams across reconnects, inactivity, streaks, awards and month boundaries', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-27T17:00:00Z'));
    const start = Date.now();
    await syncShow(true, start, true);
    const age = followAge('2018-12-16T17:00:00Z');
    const first = await attend('alpha', true, age);
    expect(first?.detail).toContain('First time');
    expect(first?.detail).toContain('7 years 4 months 11 days');
    await syncShow(true, start, true);
    expect(await attend('alpha', false, age)).toBeUndefined();
    await attend('bravo', false);
    for (let i = 0; i < 5; i++) {
      await recordActivity('alpha', { type: 'answer', correct: i !== 0 }, String(i));
      await recordActivity('alpha', { type: 'answer', correct: true }, String(i));
      await recordActivity('alpha', { type: 'win', music: true, closer: i === 3 }, String(i));
      await recordActivity('alpha', { type: 'songs' }, String(i));
    }
    await recordActivity('alpha', { type: 'gift', source: 'webhook', count: 2 }, 'gift');
    await recordActivity('alpha', { type: 'gift', source: 'irc', count: 1 }, 'recipient1');
    await recordActivity('alpha', { type: 'gift', source: 'irc', count: 1 }, 'recipient2');
    await recordActivity('alpha', { type: 'raids' }, 'raid');
    await recordCasinoRound('r1', [{ login: 'alpha', profit: -150 }]);
    await recordCasinoRound('r2', [{ login: 'alpha', profit: 900 }, { login: 'alpha', profit: -100 }]);
    await recordCasinoRound('r2', [{ login: 'alpha', profit: 5000 }]);
    vi.advanceTimersByTime(30 * 60_000);
    const allTime = await syncShow(true, start, true);
    expect(allTime.awards).toContainEqual({ username: 'alpha', title: 'The Professor', detail: '80% trivia accuracy' });
    await attend('alpha', false);
    expect((await syncShow(false, 0, true)).winner?.username).toBe('alpha');
    expect((await syncShow(false, 0, true)).winner).toBeUndefined();
    const book = await recordBook('alpha');
    for (const fact of ['first in 1', 'early 1', 'late 1', 'requests played 5', '90s music 5', '4/5 correct', 'bounties closed 1', 'best win 800', 'comeback 150', 'gifted subs 2', 'raids 1']) {
      expect(book).toContain(fact);
    }
    const titles = await recordBook('alpha', true);
    for (const title of ['The Professor', 'Channel OG', 'High Roller', 'The Closer', 'Music Historian', 'Resident DJ']) expect(titles).toContain(title);
    vi.advanceTimersByTime(86_400_000);
    await syncShow(true, Date.now(), true);
    await attend('alpha', false);
    expect(await recordBook('alpha')).toContain('streak 2');
    await syncShow(false, 0, true);
    vi.advanceTimersByTime(86_400_000);
    await syncShow(true, Date.now(), true);
    await syncShow(false, 0, true);
    vi.setSystemTime(new Date('2026-05-01T17:00:00Z'));
    const next = Date.now() - 61_000;
    const ceremony = await syncShow(true, next, true);
    expect(ceremony.awards ?? []).not.toContainEqual({ username: 'alpha', title: 'The Professor', detail: '80% trivia accuracy' });
    expect((await syncShow(true, next, true)).awards).toBeUndefined();
    await attend('alpha', false);
    expect(await recordBook('alpha')).toContain('streak 1 (best 2)');
    await syncShow(false, 0, true);
  });

  it('shares a 450-second limit and allows only two different recognitions per day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-10T17:00:00Z'));
    const celebrate = (chat: number, name = 'delta') => automaticSpotlight(name, undefined, { chat, regulars: 1 });
    expect((await celebrate(100))?.detail).toContain('100 chat');
    vi.advanceTimersByTime(449_999);
    expect(await celebrate(100, 'echo')).toBeNull();
    vi.advanceTimersByTime(1);
    expect(await celebrate(100)).toBeNull();
    expect((await celebrate(250))?.detail).toContain('250 chat');
    vi.advanceTimersByTime(450_000);
    expect(await celebrate(500)).toBeNull();
    expect((await celebrate(100, 'echo'))?.detail).toContain('100 chat');
  });

  it('parses multiword guesses and the record book', () => {
    expect(parseChatCommand('!Answer new york')).toMatchObject({ id: 'answer', args: ['new', 'york'] });
    expect(parseChatCommand('!elroyrecords titles')).toMatchObject({ id: 'records', args: ['titles'] });
  });
});
