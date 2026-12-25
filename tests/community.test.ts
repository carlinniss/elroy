import { describe, expect, it, vi } from 'vitest';
import { updateBounty } from '@/lib/elroy-bounty';
import { getPlayerChips } from '@/lib/blackjack';
import { creditChat, getViewerRanks } from '@/lib/viewer-ranks';
import { emptySongRequestState, fairQueue, planSongRequestTick, type SongRequest } from '@/lib/song-requests';

describe('community features', () => {
  it('credits spaced chat, counts days once, and retains monthly scores', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-05-12T17:00:00Z'));
      await creditChat('homie');
      await creditChat('homie');
      vi.advanceTimersByTime(10_000);
      await creditChat('homie');
      expect((await getViewerRanks()).chat).toContainEqual({ username: 'homie', score: 2 });
      expect((await getViewerRanks()).regulars).toContainEqual({ username: 'homie', score: 1 });
      vi.advanceTimersByTime(24 * 60 * 60_000);
      await creditChat('homie');
      expect((await getViewerRanks()).regulars).toContainEqual({ username: 'homie', score: 2 });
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
    const snapshot = { playing: true, deviceId: 'phone', track: { id:'old', name:'Old', artists:['X'], durationMs: 10000, progressMs:9000, album:'', releaseYear:null, trackUrl:null, isPlaying:true } };
    expect(planSongRequestTick({ ...state, pinnedDevice: 'studio' }, snapshot).push).toBeNull();
    expect(planSongRequestTick({ ...state, held: true }, snapshot).push).toBeNull();
    expect(planSongRequestTick({ ...state, pinnedDevice: 'phone' }, snapshot).push?.id).toBe('a1');
  });
});
