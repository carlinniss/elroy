import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/twitch/follow-info/route';
import { GET as aboutMe } from '@/app/api/users/aboutme/route';
import { generateBrainText } from '@/lib/brain';
import { recordUserMemory } from '@/lib/user-memory';
import { parseChatCommand } from '@/lib/bot-commands';
import { asksFollowTime } from '@/lib/elroy-mention';
import { followAge } from '@/lib/follow-tenure';
import { spotlightLine } from '@/lib/overlay-echo';

vi.mock('@/lib/brain', () => ({ generateBrainText: vi.fn(async () => ({
  text: 'You have been following for 6 years! Nice trivia win.',
})) }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Twitch follow time', () => {
  it('counts completed time across midnight and waits for the anniversary hour', () => {
    vi.stubEnv('ELROY_TIMEZONE', 'America/New_York');
    const age = (end: string) => followAge('2025-12-28T21:24:19Z', new Date(end));
    expect(age('2025-12-28T21:24:30Z')?.tenure).toBe('less than a minute');
    expect(age('2025-12-29T18:00:59Z')?.tenure).toBe('20 hours 36 minutes');
    expect(age('2025-12-29T21:24:19Z')?.tenure).toBe('1 day');
    expect(age('2026-12-28T21:24:18Z')).toMatchObject({ years: 0, milestone: null, tenure: '11 months 29 days' });
    expect(age('2026-12-28T21:24:19Z')).toMatchObject({ years: 1, milestone: '1 year' });
    expect(followAge('bad date')).toBeNull();
  });

  it('handles follow time questions and repeats the card duration only once', () => {
    for (const command of ['!followtime', '!FollowAge']) {
      expect(parseChatCommand(command + ' @viewer')).toMatchObject({ id: 'followtime', args: ['@viewer'] });
    }
    expect(asksFollowTime('Elroy how long have I been following?')).toBe(true);
    expect(asksFollowTime('What’s my follow age Elroy?')).toBe(true);
    expect(asksFollowTime('Elroy when did I follow?')).toBe(true);
    expect(asksFollowTime('Elroy, how long is the stream?')).toBe(false);
    const card = { username: 'a', tenure: '2 years 4 days', detail: 'Welcome back!' };
    expect(spotlightLine(card)).toContain(card.tenure);
    expect(spotlightLine({ ...card, detail: card.tenure + ' with us!' }).split(card.tenure)).toHaveLength(2);
  });

  it('separates unavailable data from verified results and recovers after a failed read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T18:00:59Z'));
    vi.stubEnv('ELROY_TIMEZONE', 'America/New_York');
    vi.stubEnv('ELROY_CONTROL_SECRET', 'test');
    vi.stubEnv('TWITCH_BROADCASTER_LOGIN', 'host');
    vi.stubEnv('TWITCH_BOT_OAUTH_TOKEN', '');
    vi.stubEnv('TWITCH_OAUTH_TOKEN', 'test');
    const read = () => GET(new Request('http://localhost/api/twitch/follow-info?username=@Ace',
      { headers: { Authorization: 'Bearer test' } }));
    let available = false;
    let data: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      if (!available) throw new Error('offline');
      if (url.endsWith('/validate')) return Response.json({ login: 'host', user_id: '1', client_id: 'app',
        scopes: ['moderator:read:followers'] });
      if (url.endsWith('/users?login=ace')) return Response.json({ data: [{ id: '3' }] });
      if (url.endsWith('/channels/followers?broadcaster_id=1&user_id=3')) return Response.json({ data, total: data.length });
      throw new Error('unexpected lookup');
    });
    expect((await read()).status).toBe(503);
    available = true;
    vi.advanceTimersByTime(60_000);
    expect(await (await read()).json()).toEqual({ following: false });
    data = [{ user_id: '4', followed_at: '2026-12-28T21:24:19Z' }];
    expect((await read()).status).toBe(503);
    data = [{ user_id: '3', followed_at: '2026-12-28T21:24:19Z' }];
    expect(await (await read()).json()).toMatchObject({ following: true, tenure: '20 hours 37 minutes', since: '2026-12-28' });
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'test');
    await recordUserMemory('ace', 'Ace', { type: 'follow', followedAt: '2020-01-02T16:00:00Z' });
    const about = async () => (await aboutMe(new Request('http://localhost/api/users/aboutme?username=ace',
      { headers: { Authorization: 'Bearer test' } }))).json();
    expect((await about()).text).toBe('Thanks for following for 20 hours 37 minutes! Nice trivia win.');
    expect(vi.mocked(generateBrainText).mock.calls[0][0].prompt).not.toContain('2020-01-02');
    available = false;
    expect((await about()).text).toBe('Nice trivia win.');
  });
});
