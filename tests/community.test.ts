import { describe, expect, it, vi } from 'vitest';
import { updateBounty } from '@/lib/elroy-bounty';
import { getPlayerChips } from '@/lib/blackjack';
import { creditChat, getViewerRanks } from '@/lib/viewer-ranks';
import { followAge } from '@/lib/follow-tenure';
import { automaticSpotlight, viewerStats } from '@/lib/viewer-spotlight';
import { incrementTriviaWin } from '@/lib/trivia-scores';
import { emptySongRequestState, fairQueue, planSongRequestTick, type SongRequest } from '@/lib/song-requests';

describe('community features', () => {
  it('uses real anniversaries and gives viewers a week to check in', () => {
    const age = (start: string, end: string) => followAge(start + 'T17:00:00Z', new Date(end + 'T17:00:00Z'));
    expect(age('2024-02-29', '2025-02-27')?.milestone).toBeNull();
    expect(age('2024-02-29', '2025-02-28')?.milestone).toBe('1 year');
    expect(age('2025-01-31', '2025-03-01')).toMatchObject({ tenure: '1 month 1 day', milestone: '1 month' });
    expect(age('2025-01-31', '2025-03-07')?.milestone).toBeNull();
    expect(age('2025-04-01', '2025-10-02')?.milestone).toBe('6 months');
    expect(age('2025-04-02', '2025-04-01')).toBeNull();
  });

  it('features verified milestones once and spaces shoutouts across viewers', async () => {
    vi.useFakeTimers();
    vi.stubEnv('NEXT_PUBLIC_TWITCH_CHANNEL', 'host');
    vi.stubEnv('TWITCH_BOT_OAUTH_TOKEN', 'chat-only');
    vi.stubEnv('TWITCH_OAUTH_TOKEN', 'broadcaster');
    const twitch = vi.fn(async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get('Authorization');
      if (url.endsWith('/validate')) {
        const host = auth === 'OAuth broadcaster';
        return Response.json({ login: host ? 'host' : 'bot', user_id: host ? '1' : '2', client_id: 'app',
          scopes: host ? ['moderator:read:followers'] : ['chat:read'] });
      }
      if (url.includes('/users?')) return Response.json({ data: [{ id: '3' }] });
      if (auth !== 'Bearer broadcaster' || !url.includes('broadcaster_id=1&user_id=3')) return Response.json({ data: [] });
      return Response.json({ data: [{ user_id: '3', followed_at: '2024-06-03T17:00:00Z' }] });
    });
    vi.stubGlobal('fetch', twitch);
    try {
      vi.setSystemTime(new Date('2026-06-04T17:00:00Z'));
      const scores = await creditChat('alex');
      await incrementTriviaWin('alex', 'cannabis', 3);
      const stats = await viewerStats('alex');
      expect(stats.detail).toContain('2 years 1 day');
      expect(stats.detail).toContain('1 day in chat · Chat points 1 · Trivia points 3');
      expect((await automaticSpotlight('alex', '3', scores!))?.detail).toContain('2 years 1 day');
      const regular = { chat: 50, regulars: 5 };
      expect(await automaticSpotlight('sam', '4', regular)).toBeNull();
      vi.advanceTimersByTime(901_000);
      expect(await automaticSpotlight('alex', '3', scores!)).toBeNull();
      expect((await automaticSpotlight('sam', '4', regular))?.detail).toContain('5 days');
      vi.advanceTimersByTime(86_400_000);
      expect(await automaticSpotlight('alex', '3', scores!)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it('credits spaced chat, counts days once, and retains all-time scores across the new year', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-31T17:00:00Z'));
      await incrementTriviaWin('homie', 'freaky', 8);
      await creditChat('homie');
      await creditChat('homie');
      vi.advanceTimersByTime(10_000);
      await creditChat('homie');
      expect((await getViewerRanks()).chat).toContainEqual({ username: 'homie', score: 2 });
      expect((await getViewerRanks()).regulars).toContainEqual({ username: 'homie', score: 1 });
      vi.advanceTimersByTime(24 * 60 * 60_000);
      await creditChat('homie');
      const ranks = await getViewerRanks();
      expect(ranks.trivia).toContainEqual({ username: 'homie', score: 8 });
      expect(ranks.chat).toContainEqual({ username: 'homie', score: 3 });
      expect(ranks.regulars).toContainEqual({ username: 'homie', score: 2 });
    } finally { vi.useRealTimers(); }
  });

  it('pays each contributor once after five distinct rounds and three winners', async () => {
    expect(await updateBounty()).toContain('0/5');
    for (const [i, username] of ['alice', 'bob', 'alice', 'bob', 'alice'].entries()) {
      expect(await updateBounty({ username, round: String(i) })).toBeNull();
    }
    expect(await updateBounty({ username: 'carol', round: '4' })).toBeNull();
    expect(await updateBounty({ username: 'carol', round: '5' })).toContain('Bounty cleared');
    expect(await updateBounty({ username: 'carol', round: '5' })).toBeNull();
    for (const name of ['alice','bob','carol']) expect(await getPlayerChips(name)).toBe(1100);
  });

  it('rotates requesters and holds handoffs on the wrong device or a manual hold', () => {
    const song = (id: string, user: string, at: number): SongRequest => ({
      id, trackId: id, uri: 'spotify:track:' + id, name: id, artists: 'artist', durationMs: 1000,
      requestedBy: user, requestedByDisplay: user, requestedAt: at,
    });
    const state = { ...emptySongRequestState(), queue: [song('a1','a',1), song('a2','a',2), song('b1','b',3)] };
    expect(fairQueue(state).map(item => item.id)).toEqual(['a1','b1','a2']);
    const snapshot = { playing: true, repeatState: 'off' as const, deviceId: 'phone', track: { id:'old', name:'Old', artists:['X'], durationMs: 10000, progressMs:9000, album:'', releaseYear:null, trackUrl:null, isPlaying:true } };
    expect(planSongRequestTick({ ...state, pinnedDevice: 'studio' }, snapshot).push).toBeNull();
    expect(planSongRequestTick({ ...state, held: true }, snapshot).push).toBeNull();
    expect(planSongRequestTick({ ...state, pinnedDevice: 'phone' }, snapshot).push?.id).toBe('a1');
  });
});
