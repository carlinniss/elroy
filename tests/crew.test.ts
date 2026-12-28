import { afterEach, describe, expect, it, vi } from 'vitest';
import { allowOptionalPost, groupGameLines } from '@/lib/chat-pacing';
import { attend, challengeAt, crewGoal, hallOfFame, recordActivity, recordBook, recordCasinoRound, recordTriviaMatch, syncShow, weeklyProgress } from '@/lib/recognition';
import { rivalry } from '@/lib/rivalries';
import { advanceSongRequests, emptySongRequestState, handleSongRequestAction, songRequestStatus } from '@/lib/song-requests';
import { fetchSpotifyNowPlaying, spotifyUserFetch } from '@/lib/spotify';

vi.mock('@/lib/spotify', () => ({ fetchSpotifyNowPlaying: vi.fn(), spotifyUserFetch: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('crew features', () => {
  it('caps contributions, rotates weekly goals, remembers honors and recaps the previous stream', async () => {
    vi.useFakeTimers();
    let start = Date.parse('2026-05-04T17:00:00Z');
    while (challengeAt(start).key !== 'answers') start += 7 * 86400000;
    vi.setSystemTime(start);
    await syncShow(true, start, false);
    for (const name of ['tango', 'june', 'lou']) {
      await attend(name, false);
      for (let i = 0; i < 5; i++) await recordActivity(name, { type: 'answer', correct: false }, 'guess' + i);
      if (name === 'tango') expect((await crewGoal()).points).toBe(4);
    }
    expect((await crewGoal()).unlocked).toBe(true);
    expect(await weeklyProgress('tango')).toContain('Earned Quick Draw');
    for (let i = 0; i < 25; i++) await recordActivity('tango', { type: 'win', music: true, closer: false }, 'win' + i);
    expect(await hallOfFame(1)).toContain('@tango');
    await syncShow(false, 0, false);
    vi.advanceTimersByTime(7 * 86400000);
    await syncShow(true, Date.now(), false);
    expect((await crewGoal()).unlocked).toBe(false);
    expect((await attend('tango', false))?.detail).toContain('Last time you won 25 trivia rounds');
    expect(await weeklyProgress('tango')).toContain('0/3');
    expect(await recordBook('tango', true)).toContain('Quick Draw');
    expect(await hallOfFame(1)).toContain('25 trivia wins');
  });

  it('counts only shared rounds, with mirrored records, deduplication and net results', async () => {
    await recordTriviaMatch('123', 'tango', ['june', 'tango', 'june', 'lou']);
    await recordTriviaMatch('123', 'tango', ['june']);
    const bets = [{ login: 'june', profit: 50 }, { login: 'tango', profit: 80 }, { login: 'tango', profit: -40 }];
    await recordCasinoRound('test-round', bets);
    await recordCasinoRound('test-round', bets);
    expect(await rivalry('june', '@tango')).toContain('Trivia 0W 1L • Casino 1W 0L');
    expect(await rivalry('tango', 'june')).toContain('Trivia 1W 0L • Casino 0W 1L');
    expect(await rivalry('lou', 'june')).toContain('No shared results');
  });

  it('suppresses optional posts in quiet chat, active games and back-to-back announcements', () => {
    const now = Date.now();
    const pace = { messages: 0, lastViewer: now, lastOptional: 0 };
    expect(allowOptionalPost(pace, now, 0, false)).toBe(false);
    pace.messages = 4;
    expect(allowOptionalPost(pace, now, 0, true)).toBe(false);
    expect(allowOptionalPost(pace, now, now - 1000, false)).toBe(false);
    expect(allowOptionalPost(pace, now, 0, false)).toBe(true);
    pace.messages = 10;
    expect(allowOptionalPost(pace, now + 239999, 0, false, 1)).toBe(false);
    expect(allowOptionalPost(pace, now + 240000, 0, false)).toBe(true);
    expect(groupGameLines(['round', 'win', 'x'.repeat(460)])).toEqual(['round • win', 'x'.repeat(460)]);
  });

  it('allows a single fresh line to start conversation every four minutes without repeating in quiet chat', () => {
    const now = Date.now();
    const pace = { messages: 1, lastViewer: now, lastOptional: now };
    expect(allowOptionalPost(pace, now + 239999, 0, false, 1)).toBe(false);
    expect(allowOptionalPost(pace, now + 240000, 0, false, 1)).toBe(true);
    expect(allowOptionalPost(pace, now + 480000, 0, false, 1)).toBe(false);
    pace.messages = 1;
    expect(allowOptionalPost(pace, now + 480000, 0, false, 1)).toBe(false);
    pace.lastViewer = now + 470000;
    expect(allowOptionalPost(pace, now + 480000, 0, false, 1)).toBe(true);
  });

  it('restores the previous mode after a timed break and honors manual overrides', async () => {
    vi.useFakeTimers();
    vi.stubEnv('NEXT_PUBLIC_TWITCH_CHANNEL', 'host');
    const host = { username: 'host', isMod: true };
    const pause = (minutes: number) => handleSongRequestAction({ action: 'break', ...host, minutes });
    const toggle = (enabled: boolean) => handleSongRequestAction({ action: 'toggle', ...host, enabled });
    const show = Date.now();
    const elapse = async (ms: number) => {
      vi.advanceTimersByTime(ms);
      // Simulate the live heartbeat that OBS sends throughout the break.
      await syncShow(true, show, false);
    };
    await syncShow(true, show, false);
    const snapshot = { connected: true, playing: true, repeatState: 'off' as const, deviceId: 'studio', track: {
      name: 'First', id: 'first', artists: ['Artist'], album: '', releaseYear: null, trackUrl: null, durationMs: 210000, progressMs: 30000, isPlaying: true,
    } };
    vi.mocked(fetchSpotifyNowPlaying).mockResolvedValue(snapshot);
    expect((await pause(181)).ok).toBe(false);
    expect((await pause(0)).ok).toBe(false);
    await handleSongRequestAction({ action: 'hold', username: 'host' });
    await pause(15);
    await elapse(60_000);
    const status = await handleSongRequestAction({ action: 'status', username: 'chatter' });
    expect(status.messages[0]).toContain('14m00s');
    await pause(2);
    expect((await songRequestStatus(snapshot)).availability).toBe('off');
    await elapse(120_000);
    expect((await songRequestStatus(snapshot)).availability).toBe('waiting');
    await toggle(true);
    await pause(1);
    await elapse(60_000);
    expect((await songRequestStatus(snapshot)).availability).toBe('open');
    await pause(1);
    await toggle(false);
    await elapse(60_000);
    expect((await songRequestStatus(snapshot)).availability).toBe('off');
    await pause(1);
    await toggle(true);
    await elapse(60_000);
    expect((await songRequestStatus(snapshot)).availability).toBe('open');
    expect((await handleSongRequestAction({ action: 'protect', username: 'viewer' })).ok).toBe(false);
    await handleSongRequestAction({ action: 'protect', username: 'host' });
    expect((await songRequestStatus(snapshot)).votes).toBeUndefined();
    expect((await songRequestStatus(snapshot)).availability).toBe('open');
    const next = { ...snapshot, track: { ...snapshot.track, id: 'second' } };
    await advanceSongRequests(next);
    expect((await songRequestStatus(next)).votes).toBeUndefined();
    expect((await songRequestStatus(snapshot)).protectedTrack).toBe(false);
  });

  it('counts one changeable vote per viewer and skips once only after a fresh playback check', async () => {
    vi.useFakeTimers();
    vi.stubEnv('NEXT_PUBLIC_TWITCH_CHANNEL', 'host');
    const now = Date.now();
    const snapshot = { connected: true, playing: true, repeatState: 'off' as const, deviceId: 'studio', track: {
      name: 'Song', id: 'one', artists: ['Artist'], album: '', releaseYear: null, trackUrl: null, durationMs: 210000, progressMs: 30000, isPlaying: true,
    } };
    const playing = vi.mocked(fetchSpotifyNowPlaying);
    playing.mockResolvedValue(snapshot);
    const next = vi.mocked(spotifyUserFetch).mockClear();
    next.mockResolvedValue(new Response(null, { status: 204 }));
    const vote = (username: string, choice: 'sucks' | 'keep' = 'sucks') => handleSongRequestAction({
      action: 'vote', username, choice, trackId: 'one', deviceId: 'studio', startedAt: now - 30000,
    });
    await syncShow(false, 0, false);
    expect((await vote('a')).ok).toBe(false);
    await syncShow(true, now, false);
    const state = emptySongRequestState();
    state.pushed = {
      id: 'request-1', trackId: 'one', uri: 'spotify:track:one', artists: 'Artist', name: 'Song',
      durationMs: 210000, requestedAt: now - 45000, requestedBy: 'viewer', requestedByDisplay: 'Viewer',
      pushedAt: now - 35000, queuedByElroy: { show: now, deviceId: 'studio' },
    };
    Object.assign(globalThis, { __elroySongRequests: state });
    await advanceSongRequests(snapshot);
    await handleSongRequestAction({ action: 'hold', username: 'host' });
    expect((await vote('a')).ok).toBe(false);
    const toggle = (enabled: boolean) => handleSongRequestAction({ action: 'toggle', username: 'host', isMod: true, enabled });
    await toggle(true);
    expect((await vote('a')).votes).toEqual({ skip: 1, keep: 0 });
    await toggle(false);
    expect((await songRequestStatus(snapshot)).availability).toBe('off');
    expect((await vote('b')).ok).toBe(false);
    await toggle(true);
    expect((await songRequestStatus(snapshot)).votes).toEqual({ skip: 0, keep: 0 });
    await vote('a');
    await vote('a');
    await vote('b');
    await vote('c', 'keep');
    await vote('d', 'keep');
    await vote('e');
    expect((await songRequestStatus(snapshot)).votes).toEqual({ skip: 3, keep: 2 });
    expect(next).not.toHaveBeenCalled();
    playing.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ ...snapshot, track: { ...snapshot.track, id: 'two' } });
    expect((await vote('c')).ok).toBe(false);
    expect(next).not.toHaveBeenCalled();
    await Promise.all([vote('f'), vote('g'), vote('h')]);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith('/me/player/next?device_id=studio', { method: 'POST' });
  });
});
