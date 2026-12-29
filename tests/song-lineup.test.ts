import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attend, syncShow } from '@/lib/recognition';
import { songPickReply } from '@/lib/song-pick';
import { parseChatCommand } from '@/lib/bot-commands';
import { advanceSongRequests, emptySongRequestState, fairQueue, handleSongRequestAction as act, songRequestStatus, songWinner, type SongRequest, type SongRequestAction } from '@/lib/song-requests';
import { fetchSpotifyNowPlaying, spotifyUserFetch, type SpotifyNowPlayingSnapshot } from '@/lib/spotify';
import { fetchStreamViaHelix } from '@/lib/twitch';
import { invalidateLine } from '@/lib/spotify-lineup';
import { manageLineup, readyToSend, sameSong } from '@/lib/song-lineup';

vi.mock('@/lib/spotify', () => ({ fetchSpotifyNowPlaying: vi.fn(), spotifyUserFetch: vi.fn() }));
vi.mock('@/lib/twitch', () => ({ fetchStreamViaHelix: vi.fn(), getBroadcasterLogin: () => 'host' }));

const track = (id: string, name = id, artist = 'Artist') => ({
  id, uri: 'spotify:track:' + id, name, duration_ms: 180000, album: { release_date: '1996' }, artists: [{ name: artist }],
});
function playing(id: string, progressMs = 165000, artist = 'Host') {
  return { connected: true, playing: true, deviceId: 'studio', hasContext: undefined as boolean | undefined, repeatState: 'off' as SpotifyNowPlayingSnapshot['repeatState'], track: {
    name: id, id, artists: [artist], album: '', releaseYear: null, trackUrl: null, durationMs: 180000, progressMs, isPlaying: true,
  } };
}
let current = playing('start');
let queue: ReturnType<typeof track>[] = [];
let match = track('one');
let posts: string[] = [];
let show = 0;
let clock = Date.UTC(2026, 10, 12);
const api = vi.mocked(spotifyUserFetch);
const request = (query = 'one', username = 'dj') => act({ action: 'request', username, role: 'vip', query });
const info = (command: Extract<SongRequestAction, { action: 'info' }>['command'], username = 'dj') => act({ action: 'info', username, command });
const manage = (command: string) => act({ action: 'manage', isMod: true, command, username: 'host' });

beforeEach(async () => {
  vi.useFakeTimers();
  clock += 7200000;
  vi.setSystemTime(clock);
  vi.stubEnv('NEXT_PUBLIC_TWITCH_CHANNEL', 'host');
  vi.stubEnv('TWITCH_CLIENT_ID', 'local');
  vi.stubEnv('TWITCH_CLIENT_SECRET', 'local');
  vi.mocked(fetchStreamViaHelix).mockResolvedValue({ status: 'live', source: 'twitch', viewer_count: 3 });
  show = clock - 20 * 60000;
  await syncShow(true, show, false);
  Object.assign(globalThis, { __elroySongRequests: { ...emptySongRequestState(), direct:false, rotation:true } });
  invalidateLine();
  queue = [];
  posts = [];
  current = playing('start');
  match = track('one');
  vi.mocked(fetchSpotifyNowPlaying).mockImplementation(async () => current);
  api.mockImplementation(async (path, options) => {
    if (options?.method === 'POST') {
      posts.push(path);
      queue.push(match);
      return new Response(null, { status: 204 });
    }
    if (path === '/me/player/queue') return Response.json({ currently_playing: track(current.track.id, current.track.name, current.track.artists[0]), queue });
    if (path.startsWith('/search')) return Response.json({ tracks: { items: [match] } });
    throw new Error('Unexpected call');
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('numbered song replies', () => {
  beforeEach(() => {
    const original = api.getMockImplementation()!;
    api.mockImplementation(async (path, opts) => path.startsWith('/search')
      ? Response.json({ tracks: { items: [track('abc', 'Light', 'Alex'), track('def', 'Light', 'Blair')] } })
      : original(path, opts));
  });
  it('accepts only the requester’s offered number once and preserves dedications', async () => {
    const offered = await act({ action: 'request', username: 'dj', role: 'vip', query: 'dedicate @friend Light', numberReplies: true });
    expect(offered.pickMenu).toEqual({ count: 2, expires: Date.now() + 120000 });
    expect(offered.messages[0]).toContain('Reply with 1 or 2');
    const menus = new Map([['dj', offered.pickMenu!]]);
    expect(songPickReply(menus, 'other', '1')).toBeUndefined();
    for (const m of ['0', '3', '1!', '1 please', '!answer 1']) expect(songPickReply(menus, 'dj', m)).toBeUndefined();
    const command = songPickReply(menus, 'Dj', ' 1 ')!;
    expect(command).toBe('!sr pick 1');
    expect(songPickReply(menus, 'dj', '1')).toBeUndefined();
    const selected = await request(parseChatCommand(command)!.args.join(' '));
    expect(selected.messages[0]).toContain('Light — Alex for @friend');
  });
  it('keeps the explicit pick command for older overlays', async () => {
    expect((await request('Light')).messages[0]).toContain('Type !sr pick 1');
    expect((await request('pick 2')).messages[0]).toContain('Light — Blair');
  });
  it('leaves expired replies alone and handles three options independently per viewer', () => {
    const menu = { count: 3, expires: 200 };
    const menus = new Map([['a', menu], ['b', menu], ['c', menu]]);
    expect(songPickReply(menus, 'a', '1', 200)).toBeUndefined();
    expect(songPickReply(menus, 'b', '2', 199)).toBe('!sr pick 2');
    expect(songPickReply(menus, 'c', '3', 199)).toBe('!sr pick 3');
    expect(menus.size).toBe(0);
  });
});

describe('YouTube requests', () => {
  const link = 'https://youtu.be/aB1_-345678?si=test';
  it('resolves metadata, keeps dedications and queues the Spotify URI once', async () => {
    const fetchMeta = vi.fn().mockResolvedValue(Response.json({ title: 'Artist - one (Official Video)' }));
    vi.stubGlobal('fetch', fetchMeta);
    const result = await request('dedicate @friend ' + link);
    expect(result.messages[0]).toContain('one — Artist for @friend');
    expect(fetchMeta).toHaveBeenCalledTimes(1);
    expect(fetchMeta.mock.calls[0][0].origin).toBe('https://www.youtube.com');
    expect(fetchMeta.mock.calls[0][0].pathname).toBe('/oembed');
    expect(fetchMeta.mock.calls[0][0].searchParams.get('url')).toBe('https://www.youtube.com/watch?v=aB1_-345678');
    await advanceSongRequests(current);
    expect(posts).toEqual(['/me/player/queue?uri=spotify%3Atrack%3Aone&device_id=studio']);
  });
  it('asks for a correction on a weak match, inaccessible video or invalid link without charging cooldown', async () => {
    const fetchMeta = vi.fn().mockResolvedValueOnce(Response.json({ title: 'Other - one' }))
      .mockRejectedValueOnce(new Error('unavailable'));
    vi.stubGlobal('fetch', fetchMeta);
    for (const query of [link, link, 'https://youtube.com/watch?v=bad']) {
      const result = await request(query);
      expect(result.ok).toBe(false);
      expect(result.messages[0]).toContain('!sr song title by artist');
    }
    expect(fetchMeta).toHaveBeenCalledTimes(2);
    expect((await info('mysongs')).messages[0]).toContain('No pending');
    expect((await request('one by Artist')).ok).toBe(true);
  });
  it('applies the regular blocklist to a video match', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ title: 'Artist - one' })));
    await manage('block song one');
    expect((await request(link)).messages[0]).toContain('blocked');
    expect(posts).toHaveLength(0);
  });
});

describe('playlist rotation and repeat', () => {
  async function standaloneRequest() {
    await request();
    await advanceSongRequests(current);
    current = { ...playing('one', 10000, 'Artist'), hasContext: false };
    queue = [];
    await advanceSongRequests(current);
    match = track('two', 'two', 'Second artist');
  }

  it('lets a waiting request follow a standalone request when Spotify confirms no next song', async () => {
    await standaloneRequest();
    expect((await request('two', 'another')).messages[0]).toContain('~3 min');
    expect((await songRequestStatus(current)).playlistNext).toBe(false);
    expect((await info('next')).messages[0]).not.toContain('Playlist turn');
    await Promise.all([advanceSongRequests(current), advanceSongRequests(current)]);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toContain('two');
    expect((await info('next')).messages[0]).toContain('Spotify next · two');
    expect((await act({ action: 'status', username: 'host' })).messages[0]).toContain('rotation ON');
    current = playing('two', 1200, 'Second artist');
    expect((await advanceSongRequests(current)).requestedBy).toBe('another');
  });

  it('does not fill silence, restart a paused song or reuse the previous track', async () => {
    current = playing('previous', 10000);
    await standaloneRequest();
    current.track.progressMs = 179000;
    await advanceSongRequests(current);
    expect((await act({ action: 'status', username: 'host' })).messages[0]).toContain('nothing queued next');
    current.playing = false;
    await request('two', 'another');
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
    expect(api.mock.calls.some(([path]) => path.includes('/player/play'))).toBe(false);
  });

  it.each([true, undefined])('preserves the playlist turn for a real or unknown context (%s)', async hasContext => {
    await standaloneRequest();
    current.hasContext = hasContext;
    await request('two', 'another');
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
  });

  it('preserves a manual song that appears between checks of the empty queue', async () => {
    await standaloneRequest();
    await request('two', 'another');
    queue = [track('manual')];
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
    current = playing('manual', 500);
    queue = [];
    vi.advanceTimersByTime(6000);
    await advanceSongRequests(current);
    expect(posts).toHaveLength(2);
  });

  it('requires a fresh empty queue and no context before making an exception to rotation', async () => {
    await standaloneRequest();
    await request('two', 'another');
    vi.mocked(fetchSpotifyNowPlaying).mockResolvedValueOnce({ ...current, hasContext: true });
    await advanceSongRequests(current);
    vi.advanceTimersByTime(6000);
    api.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
  });

  it('preserves explicit playlist rotation across reloads, including both wait estimates', async () => {
    queue = [track('playlist', 'playlist', 'Host')];
    await request();
    await advanceSongRequests(current);
    current = playing('one', 165000, 'Artist');
    queue = [track('playlist', 'playlist', 'Host')];
    await advanceSongRequests(current);
    match = track('two');
    expect((await request('two', 'nextdj')).messages[0]).toContain('~4 min');
    const globals = globalThis as typeof globalThis & { __elroySongRequests: ReturnType<typeof emptySongRequestState> };
    const saved = JSON.parse(JSON.stringify(globals.__elroySongRequests));
    globals.__elroySongRequests = saved;
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
    expect((await info('mysongs', 'nextdj')).messages[0]).toContain('~4 min');
    expect((await songRequestStatus(current)).playlistNext).toBe(true);
    expect((await act({ action: 'status', username: 'host' })).messages[0]).toContain('rotation ON');
    current = playing('playlist');
    queue = [];
    await advanceSongRequests(current);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toContain('two');
  });
  it('lets mods opt out and restore rotation, including a manually started request', async () => {
    await request();
    match = track('two');
    await request('two', 'nextdj');
    current = playing('one', 165000, 'Artist');
    await advanceSongRequests(current);
    expect(posts).toHaveLength(0);
    expect((await act({ action: 'manage', isMod: false, username: 'viewer', command: 'rotation off' })).ok).toBe(false);
    expect((await manage('rotation maybe')).ok).toBe(false);
    expect((await manage('rotation off')).ok).toBe(true);
    await advanceSongRequests(current);
    expect(posts).toHaveLength(0);
    expect((await act({action:'status',username:'host'})).messages[0]).toContain('request priority');
    expect((await manage('rotation on')).ok).toBe(true);
  });
  it.each(['track', 'context'] as const)('clears %s repeat once and waits for confirmation', async mode => {
    await request();
    current.repeatState = mode;
    api.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await advanceSongRequests(current);
    await advanceSongRequests(current);
    expect(api.mock.calls.filter(([,opts]) => opts?.method === 'PUT')).toEqual([
      ['/me/player/repeat?state=off&device_id=studio', { method: 'PUT' }],
    ]);
    expect(posts).toHaveLength(0);
    expect((await songRequestStatus(current)).repeatPending).toBe(true);
    current.repeatState = 'off';
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
  });
  it('avoids changing repeat offline, during holds, when disabled or after a device change', async () => {
    current.repeatState = 'context';
    await act({ action: 'hold', username: 'host' });
    await advanceSongRequests(current);
    await act({ action: 'toggle', username: 'host', isMod: true, enabled: false });
    await advanceSongRequests(current);
    await act({ action: 'toggle', username: 'host', isMod: true, enabled: true });
    vi.mocked(fetchSpotifyNowPlaying).mockResolvedValueOnce({ ...current, deviceId: 'phone' });
    await advanceSongRequests(current);
    await syncShow(false, 0, false);
    await advanceSongRequests(current);
    expect(api).not.toHaveBeenCalled();
  });
  it('holds when repeat status is missing or changes during queue verification', async () => {
    await request();
    current.repeatState = 'unknown';
    await advanceSongRequests(current);
    expect(posts).toHaveLength(0);
    current.repeatState = 'off';
    vi.mocked(fetchSpotifyNowPlaying).mockResolvedValueOnce({ ...current, repeatState: 'track' });
    await advanceSongRequests(current);
    expect(posts).toHaveLength(0);
  });
  it('backs off after a refused repeat change even when the line is empty', async () => {
    current.repeatState = 'track';
    api.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
    await advanceSongRequests(current);
    vi.advanceTimersByTime(70000);
    await syncShow(true, show, false);
    await advanceSongRequests(current);
    expect(api).toHaveBeenCalledTimes(1);
  });
});

describe('host-approved standby recovery', () => {
  const id = 'A'.repeat(22);
  const wanted = 'B'.repeat(22);
  const configure = (username = 'host', target = 'spotify:track:' + id) => act({ action: 'standby', username, target });
  const startCalls = () => api.mock.calls.filter(([path]) => path.startsWith('/me/player/play?'));
  async function standby() {
    current = { ...playing(id, 0), hasContext: false, playing: false };
    current.track.isPlaying = false;
    Object.assign(current, { pausedOnComputer: true });
    await configure();
    match = track(wanted);
  }
  it('stays silent without requests and starts only the selected request once, with credit and voting', async () => {
    await standby();
    await advanceSongRequests(current);
    expect(api).not.toHaveBeenCalled();
    await request();
    api.mockResolvedValueOnce(Response.json({ currently_playing: track(id), queue: [] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await Promise.all([advanceSongRequests(current), advanceSongRequests(current)]);
    expect(startCalls()).toEqual([['/me/player/play?device_id=studio', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris: ['spotify:track:' + wanted] }),
    }]]);
    current = playing(wanted, 35000, 'Artist');
    expect((await advanceSongRequests(current)).requestedBy).toBe('dj');
    expect((await songRequestStatus(current)).votes).toEqual({ keep: 0, skip: 0 });
    expect((await info('mysongs')).messages[0]).toContain('No pending');
  });
  it('guards the host setting and excludes the idle song from requests', async () => {
    expect((await configure('viewer')).ok).toBe(false);
    await standby();
    match = track(id);
    expect((await request()).messages[0]).toContain('blocked');
    await configure('host', 'off');
    match = track(wanted);
    await request();
    await advanceSongRequests(current);
    expect(startCalls()).toHaveLength(0);
  });
  it.each(['finished', 'paused', 'not observed', 'different source'])('distinguishes a zero reset after a request from a manual pause (%s)', async mode => {
    await configure();
    await request();
    await advanceSongRequests(current);
    queue = [];
    current = { ...playing('one', mode === 'not observed' ? 60000 : 173000, 'Artist'), hasContext: false };
    await advanceSongRequests(current);
    current.playing = false;
    current.track.isPlaying = false;
    Object.assign(current, { pausedOnComputer: true });
    if (mode === 'paused') await advanceSongRequests(current);
    current.track.progressMs = 0;
    if (mode === 'different source') current.track.id = 'different';
    match = track(wanted, 'Second', 'Other');
    await request('second', 'viewer2');
    await advanceSongRequests(current);
    expect(startCalls()).toHaveLength(0);
    vi.advanceTimersByTime(8000);
    if (mode === 'finished') {
      api.mockResolvedValueOnce(Response.json({ currently_playing: track('one'), queue: [] }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
    }
    await advanceSongRequests(current);
    expect(startCalls()).toHaveLength(mode === 'finished' ? 1 : 0);
  });
  it.each(['mid-track','other track','device','playlist','manual queue','hold','off','offline','unconfirmed queue','changed during check'])('respects %s', async reason => {
    await standby();
    await request();
    if (reason === 'mid-track') current.track.progressMs = 1;
    if (reason === 'other track') current.track.id = 'different';
    if (reason === 'device') Object.assign(current, { pausedOnComputer: false });
    if (reason === 'playlist') current.hasContext = true;
    if (reason === 'manual queue') queue = [track('manual')];
    if (reason === 'hold') await act({ action: 'hold', username: 'host' });
    if (reason === 'off') await act({ action: 'toggle', username: 'host', isMod: true, enabled: false });
    if (reason === 'offline') await syncShow(false, 0, false);
    if (reason === 'unconfirmed queue') api.mockResolvedValueOnce(Response.json({ queue: [] }));
    if (reason === 'changed during check') vi.mocked(fetchSpotifyNowPlaying).mockResolvedValueOnce(playing('manual'));
    await advanceSongRequests(current);
    expect(startCalls()).toHaveLength(0);
    expect((await info('mysongs')).messages[0]).toContain('#1');
  });
});

describe('Spotify handoff safety', () => {
  it('queues at playlist start, handles an early Next and waits for another playlist turn', async () => {
    current = playing('playlist', 0);
    await request();
    const first = await advanceSongRequests(current, { deliver: false });
    expect(first.intro).toBeNull();
    expect(posts).toEqual(['/me/player/queue?uri=spotify%3Atrack%3Aone&device_id=studio']);
    expect((await info('next')).messages[0]).toContain('Spotify next · one');
    expect((await act({ action: 'wrongsong', username: 'dj' })).messages[0]).toContain('locked');
    match = track('two');
    await request('two', 'otherdj');
    expect((await advanceSongRequests(current)).intro).toBeNull();
    queue = [];
    current = playing('one', 500, 'Artist');
    const skipped = await advanceSongRequests(current);
    expect(skipped.requestedBy).toBe('dj');
    expect(skipped.intro).toBeNull();
    expect(posts).toHaveLength(1);
    current = playing('playlist2', 250);
    await Promise.all([advanceSongRequests(current), advanceSongRequests(current)]);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toContain('two');
  });
  it('accepts a mid-song request immediately but saves its intro until the end', async () => {
    current = playing('host', 75000);
    await request();
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
    expect((await advanceSongRequests(current)).intro).toBeNull();
    current.track.progressMs = 160000;
    expect((await advanceSongRequests(current)).intro?.trackId).toBe('one');
    expect((await advanceSongRequests(current)).intro).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it('pauses intake, polling and skip offline, preserves waiting songs, resumes once', async () => {
    await request();
    await syncShow(false, 0, false);
    await advanceSongRequests();
    expect((await request('two', 'other')).ok).toBe(false);
    expect((await act({ action: 'skip', isMod: true, username: 'host' })).ok).toBe(false);
    expect((await songRequestStatus(current)).availability).toBe('waiting');
    expect(posts).toHaveLength(0);
    await syncShow(true, clock, false);
    await Promise.all([advanceSongRequests(), advanceSongRequests()]);
    expect(posts).toEqual(['/me/player/queue?uri=spotify%3Atrack%3Aone&device_id=studio']);
    vi.advanceTimersByTime(61000);
    expect((await songRequestStatus(current)).votes).toBeUndefined();
  });
  it('checks Twitch again before sending and never follows a device switch', async () => {
    await request();
    vi.mocked(fetchStreamViaHelix).mockResolvedValueOnce({ status: 'offline', source: 'twitch', viewer_count: 0 });
    await advanceSongRequests(current);
    vi.advanceTimersByTime(6000);
    vi.mocked(fetchSpotifyNowPlaying).mockResolvedValueOnce({ ...current, deviceId: 'phone' });
    await advanceSongRequests(current);
    expect(posts).toHaveLength(0);
    expect((await info('mysongs')).messages[0]).toContain('one');
  });
  it('tracks an alternate release already queued behind a manual pick, with the real wait', async () => {
    await request();
    queue = [track('manual'), track('other', 'one - Remastered')];
    await advanceSongRequests(current);
    expect(posts).toHaveLength(0);
    expect((await info('mysongs')).messages[0]).toContain('~4 min');
    expect((await info('next')).messages[0]).toContain('manual / one');
    queue = [];
    vi.advanceTimersByTime(16000);
    expect((await advanceSongRequests(current)).messages).toHaveLength(0);
    vi.advanceTimersByTime(13000);
    expect((await advanceSongRequests(current)).messages[0]).toContain('!sr replay');
    expect((await advanceSongRequests(current)).messages).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });
  it('holds when the queue is stale, malformed or rate limited', async () => {
    await request();
    api.mockResolvedValueOnce(Response.json({ currently_playing: track('different'), queue: [] }));
    await advanceSongRequests(current);
    vi.advanceTimersByTime(6000);
    api.mockResolvedValueOnce(Response.json({}));
    await advanceSongRequests(current);
    vi.advanceTimersByTime(6000);
    api.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }));
    await advanceSongRequests(current);
    vi.advanceTimersByTime(10000);
    await advanceSongRequests(current);
    expect(posts).toHaveLength(0);
    vi.advanceTimersByTime(21000);
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
  });
  it('reconciles an ambiguous POST without resending', async () => {
    await request();
    api.mockResolvedValueOnce(Response.json({ currently_playing: track('start'), queue: [] }))
      .mockRejectedValueOnce(new Error('timeout'));
    await advanceSongRequests(current);
    queue.push(match);
    await advanceSongRequests(current);
    expect(api.mock.calls.filter(([,opts]) => opts?.method === 'POST')).toHaveLength(1);
    expect((await info('mysongs')).messages[0]).toContain('🔒');
  });
  it('rejects a song already in Spotify and recognizes manual playback of a waiting request', async () => {
    queue = [match];
    expect((await request()).messages[0]).toContain('already coming');
    queue = [];
    await request();
    current = playing('one', 1000, 'Artist');
    expect((await advanceSongRequests(current)).requestedBy).toBe('dj');
    expect((await info('mysongs')).messages[0]).toContain('No pending');
    match = track('new', 'one (Deluxe)');
    expect((await request('new', 'jules')).messages[0]).toContain('60 minutes');
  });
});

describe('request-only voting', () => {
  const vote = (username: string, choice: 'sucks' | 'keep' = 'sucks') => act({
    action: 'vote', username, choice, trackId: current.track.id, deviceId: current.deviceId, startedAt: clock - current.track.progressMs,
  });

  it('keeps playlist songs protected even with a request locked in, while mods can still skip', async () => {
    current.track.progressMs = 5000;
    await request();
    expect((await songRequestStatus(current)).grace).toBe(false);
    current.track.progressMs = 165000;
    await advanceSongRequests(current);
    expect(posts).toHaveLength(1);
    expect((await songRequestStatus(current)).votes).toBeUndefined();
    expect((await act({ action: 'status', username: 'viewer' })).messages[0]).toContain('request voting OFF');
    for (const user of ['alice','bob','carl']) expect(await vote(user)).toEqual({ ok: false, messages: [] });
    expect((await vote('dana', 'keep')).ok).toBe(false);
    expect((await act({ action: 'skip', username: 'viewer', isMod: false })).ok).toBe(false);
    expect(posts).toHaveLength(1);
    expect((await act({ action: 'skip', username: 'host', isMod: true })).ok).toBe(true);
    expect(posts[1]).toBe('/me/player/next?device_id=studio');
  });

  it('does not turn a manual song or a track already in Spotify into a skippable request', async () => {
    await request();
    queue = [match];
    await advanceSongRequests(current);
    current = playing('one', 45000, 'Artist');
    expect((await advanceSongRequests(current)).requestedBy).toBe('dj');
    expect((await vote('alice')).ok).toBe(false);
    match = track('two');
    await request('two', 'otherdj');
    current = playing('two', 45000, 'Artist');
    expect((await advanceSongRequests(current)).requestedBy).toBe('otherdj');
    expect((await vote('bob')).ok).toBe(false);
    expect(posts).toHaveLength(0);
  });

  it('respects the stream device and the host protection override on confirmed requests', async () => {
    await request();
    await advanceSongRequests(current);
    current = playing('one', 45000, 'Artist');
    await advanceSongRequests(current);
    expect((await songRequestStatus(current)).votes).toEqual({ keep: 0, skip: 0 });
    expect((await songRequestStatus({ ...current, deviceId: 'phone' })).votes).toBeUndefined();
    await act({ action: 'protect', username: 'host' });
    expect((await songRequestStatus(current)).votes).toBeUndefined();
    expect((await vote('viewer')).ok).toBe(false);
  });

  it('rechecks the request at the skip threshold and closes voting on a playlist transition', async () => {
    await request();
    await advanceSongRequests(current);
    current = playing('one', 5000, 'Artist');
    await advanceSongRequests(current);
    expect((await songRequestStatus(current)).grace).toBe(true);
    current.track.progressMs = 45000;
    expect((await vote('a')).votes?.skip).toBe(1);
    expect((await vote('b')).votes?.skip).toBe(2);
    const playlist = playing('playlist', 45000, 'Artist');
    playlist.track.name = 'one - Remastered';
    vi.mocked(fetchSpotifyNowPlaying).mockResolvedValueOnce(current).mockResolvedValueOnce(playlist);
    expect((await vote('c')).ok).toBe(false);
    current = playlist;
    await advanceSongRequests(current);
    expect((await songRequestStatus(current)).votes).toBeUndefined();
    expect((await vote('c')).ok).toBe(false);
    expect(posts).toHaveLength(1);
  });
});

describe('request controls and recognition', () => {
  it('refunds cooldown, keeps dedications, saves and restores without overwriting', async () => {
    expect((await request()).messages[0]).toContain('under 1 min');
    await act({ action: 'wrongsong', username: 'dj' });
    expect((await request('dedicate @friend one')).ok).toBe(true);
    expect((await manage('savequeue')).ok).toBe(true);
    expect((await manage('savequeue')).ok).toBe(false);
    expect((await manage('loadqueue')).ok).toBe(true);
    await advanceSongRequests(current);
    current = playing('one', 5000, 'Artist');
    expect((await advanceSongRequests(current)).messages[0]).toContain('for @friend');
    expect((await songRequestStatus(current)).dedication).toBe('friend');
    expect((await info('lastsong')).messages[0]).toContain('start');
    await info('save');
    expect((await info('favorites')).messages[0]).toContain('one');
    expect((await info('favorites', 'other')).messages[0]).toContain('No favorites');
  });
  it('applies moderator limits, themes and artist or title blocks', async () => {
    expect((await act({ action: 'manage', command: 'max 2', username: 'a', isMod: false })).ok).toBe(false);
    await manage('max 2');
    expect((await request()).ok).toBe(false);
    await manage('max 5');
    await manage('limit 1');
    await manage('theme 90s');
    match.album.release_date = '2020';
    expect((await request()).ok).toBe(false);
    await manage('theme rnb');
    expect((await request()).ok).toBe(true);
    expect((await request()).messages[0]).toContain('stream limit');
    await manage('block artist Artist');
    expect((await info('mysongs')).messages[0]).toContain('No pending');
    expect((await request('one', 'another')).ok).toBe(false);
    await manage('unblock artist Artist');
    await manage('block song one');
    expect((await request('one', 'another')).ok).toBe(false);
    await manage('unblock song one');
    expect((await request('one', 'another')).ok).toBe(true);
  });
  it('enforces 30 seconds and scores changes once, excluding self votes from awards', async () => {
    await request();
    await advanceSongRequests(current);
    current = playing('one', 29999, 'Artist');
    await advanceSongRequests(current);
    const vote = (username: string, choice: 'keep' | 'sucks') => act({ action: 'vote', username, choice, trackId: 'one', deviceId: 'studio', startedAt: clock - 30000 });
    expect((await vote('a', 'keep')).ok).toBe(false);
    current.track.progressMs = 30000;
    await vote('dj', 'keep');
    expect(await songWinner(show)).toBeUndefined();
    await vote('a', 'sucks');
    await vote('a', 'keep');
    await vote('a', 'keep');
    expect((await info('dj')).messages[0]).toContain('1 keep / 0 skip');
    expect((await info('djs')).messages[0]).toContain('@dj +1');
    expect((await songWinner(show))?.username).toBe('dj');
    expect(await songWinner(show + 1)).toBeUndefined();
  });
  it('gives one active viewer golden priority and previews the next songs', async () => {
    current = playing('start', 9000);
    await request();
    for (const user of ['active', 'later']) {
      for (let i = 0; i < 5; i++) await attend(user, false);
      match = track(user);
      expect((await request(user, user)).messages[0].includes('Golden')).toBe(user === 'active');
    }
    expect((await songRequestStatus(current)).preview).toEqual(['active','one','later']);
  });
  it('preserves turns when shuffling and rests artists after two consecutive tracks', () => {
    const make = (id: string, login: string, artist: string): SongRequest => ({
      id, name: id, artists: artist, trackId: id, uri: id, durationMs: 180000, requestedAt: +id, requestedBy: login, requestedByDisplay: login,
    });
    const state = { ...emptySongRequestState(), show, queue: [make('1','a','X'), make('2','a','Y'), make('3','b','Z')] };
    manageLineup(state, 'shuffle');
    expect(new Set(fairQueue(state).slice(0,2).map(s => s.requestedBy)).size).toBe(2);
    const history = ['4','5'].map(id => ({ ...make(id, 'c','X'), at: Date.now(), show }));
    expect(readyToSend({ ...state, history }, state.queue[0])).toBe(false);
    expect(fairQueue({ ...state, history })[0].artists).not.toBe('X');
    expect(sameSong(state.queue[0], { ...state.queue[0], trackId: 'new', name: '1 - Remaster' })).toBe(true);
  });
});
