import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/videos/route';
import { parseChatCommand } from '@/lib/bot-commands';
import { activeShowStart } from '@/lib/recognition';
import { fetchSpotifyNowPlaying, spotifyUserFetch } from '@/lib/spotify';
import { listedDuration, videoMetadata } from '@/lib/video-media';
import { videoLength } from '@/lib/video-requests';
import { sendTwitchChatMessage } from '@/lib/twitch-chat';
import { videoWatchdog } from '@/lib/video-session';
import { handleSongRequestAction, advanceSongRequests, emptySongRequestState, songRequestStatus } from '@/lib/song-requests';
import { songStore } from '@/lib/request-turn';

vi.mock('@/lib/recognition', () => ({ activeShowStart: vi.fn(), goldenEligible:vi.fn(), recordActivity:vi.fn() }));
vi.mock('@/lib/spotify', () => ({ fetchSpotifyNowPlaying:vi.fn(), spotifyUserFetch:vi.fn() }));
vi.mock('@/lib/redis-rest', () => ({ hasRedisStorage:() => false }));
vi.mock('next/server', () => ({after:(task:()=>Promise<void>)=>void task()}));
vi.mock('@/lib/twitch-chat', () => ({sendTwitchChatMessage:vi.fn(async()=>({login:'bot'}))}));

const host = 'test-only';
const id = 'abcdef12345';
const id2 = 'abcdef12346';
const id3 = 'abcdef12347';
const link = 'https://youtu.be/';
const source = '12345678-1234-1234-1234-123456789abc';
const access = (token:string) => ({ Authorization:'Bearer ' + token, 'Content-Type':'application/json' });
const url = 'http://localhost/api/videos';
const post = (data:object, token = host) => POST(new Request(url, { method:'POST', headers:access(token), body:JSON.stringify(data) }));
const panel = async () => (await GET(new Request(url,{ headers:access(host) }))).json();
const chat = async (command:string, arg = '', username = 'alice', mod = false) =>
  (await (await post({action:'chat', command, arg, username, mod})).json()).message;
const beat = async (event?:string, run?:string, client=source) =>
  (await post({action:'heartbeat', event, run, source:client},(await panel()).token)).json();
const idle = async (build:string, client=source) =>
  (await post({action:'heartbeat',source:client,build,canReload:true},(await panel()).token)).json();
const play = () => post({action:'play',number:1,id});
const transport = vi.mocked(spotifyUserFetch);
const player = vi.mocked(fetchSpotifyNowPlaying);
function snapshot(playing:boolean, track='song', pos=45123) {
  return { playing, deviceId:'desktop', connected:true, track:{id:track, progressMs:pos,isPlaying:playing, name:'Song',
    artists:['Artist'],album:'Album',durationMs:180000,trackUrl:null,releaseYear:null} };
}
async function pending() {
  await chat('vr','on','host',true);
  await chat('vr', link + id);
}
async function start() {
  await pending();
  await beat();
  expect((await play()).ok).toBe(true);
  const signal = await beat();
  await beat('playing',signal.run);
  return signal.run;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('ELROY_CONTROL_SECRET',host);
  vi.stubEnv('NEXT_PUBLIC_TWITCH_CHANNEL','host');
  vi.stubEnv('TWITCH_CLIENT_ID','');
  vi.stubEnv('YOUTUBE_DATA_API_KEY','');
  vi.stubEnv('YOUTUBE_API_KEY','');
  Object.assign(globalThis,{ __videoState:undefined, __videoWork:undefined, __elroySongRequests:undefined });
  vi.mocked(activeShowStart).mockResolvedValue(10);
  vi.stubGlobal('fetch',vi.fn(async () => Response.json({title:'Private title', author_name:'Creator'})));
  player.mockResolvedValue(snapshot(false));
  transport.mockResolvedValue(new Response(null,{status:204}));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe('video requests', () => {
  it('registers all chat commands without exposing an approve or play command', () => {
    for (const name of ['vr','vrqueue','vrvote','vrremove','vskip','fire','trash','vrtop'])
      expect(parseChatCommand('!' + name)?.id).toBe(name);
    expect(parseChatCommand('!vrplay')).toBeNull();
    expect(parseChatCommand('!vrapprove')).toBeNull();
  });
  it('requires control auth and limits OBS to the current run', async () => {
    const {token} = await panel();
    expect(token).not.toBe(host);
    for (const value of ['',token]) {
      expect((await GET(new Request(url,{headers:access(value)}))).status).toBe(401);
      for (const action of ['open','approve','play','stop','chat'])
        expect((await post({action,number:1,id},value)).status).toBe(401);
    }
    vi.stubEnv('ELROY_CONTROL_SECRET','');
    expect((await post({action:'open'})).status).toBe(401);
  });
  it('queues valid submissions without review, enforces limits, and blocks duplicate or fake links', async () => {
    await chat('vr','on');
    expect(await chat('vr',link+id)).toContain('closed');
    await chat('vr','on','mod',true);
    expect(await chat('vr','https://youtube.com.fake/watch?v='+id)).toContain('one YouTube');
    expect(fetch).not.toHaveBeenCalled();
    expect(await chat('vr', link+id)).toContain('added to !vrqueue');
    expect(await chat('vr', link+id2)).toContain('added to !vrqueue');
    expect(await chat('vr', link+id3)).toContain('2 videos waiting');
    expect(await chat('vrremove')).toContain('!vrremove 1 or !vrremove 2');
    expect((await panel()).queue).toHaveLength(2);
    expect(await chat('vrremove','#2')).toContain('Removed video #2');
    expect(await chat('vr', link+id,'bob')).toContain('already');
    expect(await chat('vrqueue')).toContain('Private title');
    expect(await chat('vrvote','1')).toBeUndefined();
    expect(await chat('vr','approve 1','host',true)).toContain('one YouTube');
    expect(await beat()).toBeNull();
    await chat('vrremove','','bob');
    expect((await panel()).queue).toHaveLength(1);
    await chat('vrremove');
    expect((await panel()).queue).toHaveLength(0);
    expect((await play()).ok).toBe(false);
  });
  it('keeps two slots per viewer and frees a slot only when playback starts', async () => {
    await pending();
    await chat('vr',link+id2);
    await beat();
    await play();
    expect(await chat('vr',link+id3)).toContain('2 videos waiting');
    const {run} = await beat();
    await beat('playing',run);
    expect(await chat('vr',link+id3)).toContain('added');
    expect(await chat('vr',link+'abcdef12348','bob')).toContain('added');
    expect(await chat('vrremove','2','bob')).toContain('!vrremove 4');
    expect(await chat('vrremove','3')).toContain('Removed video #3');
    expect((await panel()).queue.map((q:any)=>q.number)).toEqual([2,4]);
    expect((await panel()).current.playing).toBe(true);
  });
  it('never plays on submission, approval, votes, incorrect ID or stale controls', async () => {
    await pending();
    expect((await play()).ok).toBe(false);
    await beat();
    expect((await post({action:'approve',number:1,id,seconds:300})).ok).toBe(false);
    await chat('vrvote','1','bob');
    expect(await beat()).toBeNull();
    expect((await post({action:'play',number:1,id:id2})).ok).toBe(false);
    vi.mocked(activeShowStart).mockResolvedValueOnce(null);
    expect((await play()).ok).toBe(false);
    vi.advanceTimersByTime(7000);
    expect((await play()).ok).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });
  it('credits the selected requester, clears on end and switches names on the next host pick', async () => {
    await pending();
    await chat('vr',link+id2,'bob');
    await chat('vrvote','1','sam');
    expect(await beat()).toBeNull();
    expect((await post({action:'play',number:2,id:id2})).ok).toBe(true);
    const selected = await beat();
    expect(selected).toEqual({run:expect.any(String),id:id2,requestedBy:'bob',fire:0,trash:0});
    expect(await beat('playing',selected.run)).toEqual(selected);
    expect(await beat('ended',selected.run)).toBeNull();
    expect(await beat()).toBeNull();
    expect((await play()).ok).toBe(true);
    expect(await beat()).toMatchObject({id,requestedBy:'alice',fire:0,trash:0});
  });
  it('sends live tallies for one rating per viewer and resets them on the next pick', async () => {
    const run = await start();
    await chat('vr',link+id2,'bob');
    await chat('fire','','sam');
    await chat('fire','','sam');
    await chat('trash','','taylor');
    expect(await beat('playing',run)).toEqual({id,run,requestedBy:'alice',fire:1,trash:1});
    await chat('trash','','sam');
    expect(await beat('playing',run)).toMatchObject({run,fire:0,trash:2});
    expect(await beat('ended',run)).toBeNull();
    expect((await post({action:'play',number:2,id:id2})).ok).toBe(true);
    expect(await beat()).toMatchObject({id:id2,requestedBy:'bob',fire:0,trash:0});
  });
  it('updates only between videos and immediately accepts the reloaded source', async () => {
    vi.stubEnv('NEXT_PUBLIC_BUILD_ID','newbuild');
    await pending();
    expect(await beat()).toBeNull();
    expect((await panel()).sourceUpdate).toBe('manual');
    expect(await idle('newbuild')).toBeNull();
    expect((await panel()).sourceUpdate).toBe('current');
    expect((await play()).ok).toBe(true);
    const selected = await idle('oldbuild');
    expect(selected.id).toBe(id);
    expect((await panel()).sourceUpdate).toBe('pending');
    await beat('playing',selected.run);
    expect(await idle('oldbuild')).toEqual(selected);
    expect(await beat('ended',selected.run)).toBeNull();
    expect(await idle('oldbuild')).toEqual({reload:'newbuild'});
    expect((await panel()).connected).toBe(false);
    expect(await idle('newbuild',source.replace('1','2'))).toBeNull();
    expect(await panel()).toMatchObject({connected:true,sourceUpdate:'current'});
  });
  it('gives one queue vote and one rating per voter, counts three unique skips and never auto-advances', async () => {
    await pending();
    await chat('vr',link+id2,'bob');
    await chat('vrvote','1','sam');
    await chat('vrvote','#2','sam');
    expect((await panel()).queue.map((q:any)=>q.votes.length)).toEqual([0,1]);
    expect(await chat('vrqueue')).toMatch(/#2.*#1/);
    await beat();
    await play();
    const {run} = await beat();
    expect(await beat('playing',run,source.replace('1','2'))).toBeNull();
    await beat('playing',run);
    expect((await post({action:'stop',run:'other'})).ok).toBe(false);
    for (const command of ['trash','fire','fire']) await chat(command,'','sam');
    for (const user of ['sam','sam','taylor','sery_bot']) await chat('vskip','',user);
    expect((await panel()).current).toMatchObject({fire:1,trash:0,skip:2,stopping:false});
    await chat('vskip','','jules');
    expect(await beat()).toEqual({close:run});
    expect(await beat('closed',run)).toBeNull();
    expect(await beat()).toBeNull();
    expect((await panel()).queue[0].id).toBe(id2);
    expect(await chat('vrtop')).toContain('@alice');
    expect(transport).not.toHaveBeenCalled();
  });
  it('pauses and resumes the same Spotify session in place only after the screen is blank', async () => {
    player.mockResolvedValueOnce(snapshot(true));
    const run = await start();
    expect(transport).toHaveBeenCalledWith('/me/player/pause?device_id=desktop',expect.objectContaining({method:'PUT'}));
    expect((await handleSongRequestAction({action:'skip',username:'host',isMod:true})).ok).toBe(false);
    expect((await advanceSongRequests()).messages).toEqual([]);
    await post({action:'stop',run});
    expect(transport).toHaveBeenCalledTimes(1);
    await beat('closed',run);
    await beat('closed',run);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1][0]).toBe('/me/player/play?device_id=desktop');
    expect(transport.mock.calls[1][1]?.body).toBeUndefined();
  });
  it('respects manual changes and clears a disconnected player', async () => {
    player.mockResolvedValueOnce(snapshot(true)).mockResolvedValue(snapshot(false,'changed'));
    await start();
    vi.advanceTimersByTime(11000);
    await videoWatchdog();
    expect((await panel()).current).toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('returns blocked videos to the queue without replaying them', async () => {
    await pending(); await beat();
    player.mockResolvedValueOnce(snapshot(true));
    transport.mockResolvedValueOnce(new Response(null,{status:403}));
    expect((await play()).ok).toBe(false);
    expect(await beat()).toBeNull();
    await play();
    const {run} = await beat();
    await beat('failed',run);
    expect((await panel()).queue[0].id).toBe(id);
    expect(await beat()).toBeNull();
  });
  it('only reads the exact video listing and formats the length on the panel', async () => {
    const html = '"videoRenderer":{"videoId":"' + id + '","ownerText":{"navigationEndpoint":{"browseEndpoint":{}}},' +
      '"lengthText":{"accessibility":{"accessibilityData":{"label":"8 minutes, 20 seconds"}},"simpleText":"8:20"}}';
    expect(listedDuration(html,id)).toBe(500);
    expect(videoLength(500)).toBe('8:20');
    expect(listedDuration(html,id2)).toBeUndefined();
    expect(listedDuration('"videoRenderer":{"videoId":"' + id2 + '"},' + html,id2)).toBeUndefined();
    expect(listedDuration(html.replace('8:20','1:24:59'),id)).toBe(5099);
  });
  it('accepts 10:00 and tells the requester immediately when the listing exceeds 10 minutes', async () => {
    vi.stubEnv('YOUTUBE_DATA_API_KEY','fake');
    const metadata = (videoId:string,duration:string) => vi.stubGlobal('fetch',vi.fn(async()=>Response.json({
      items:[{id:videoId,snippet:{title:'Title',channelTitle:'A',liveBroadcastContent:'none'},
        status:{uploadStatus:'processed',embeddable:true},contentDetails:{duration}}]})));
    await chat('vr','on','host',true);
    metadata(id,'PT10M1S');
    expect(await chat('vr',link+id)).toContain('@alice That video is 10:01, over the 10-minute limit');
    expect((await panel()).queue).toHaveLength(0);
    metadata(id,'PT10M');
    expect(await chat('vr',link+id)).toContain('added');
    expect((await panel()).queue[0].seconds).toBe(600);
    await beat(); await play();
    const {run} = await beat();
    for(let i=0;i<62;i++){
      vi.advanceTimersByTime(9500);
      expect(await beat('playing',run)).toMatchObject({run});
    }
    expect((await panel()).current.item.seconds).toBe(600);
  });
  it.each(['preview','player'])('notifies once when %s discovers an overlong request', async kind => {
    await pending();
    const token = (await panel()).token;
    if(kind==='player') { await beat(); await play(); }
    const run = (await panel()).current?.run;
    const report = () => kind==='preview'
      ? post({action:'duration',number:1,id,seconds:650})
      : post({action:'heartbeat',source,event:'long',seconds:650,run},token);
    await report(); await report();
    expect(sendTwitchChatMessage).toHaveBeenCalledTimes(1);
    expect(sendTwitchChatMessage).toHaveBeenCalledWith(expect.stringContaining('@alice That video is 10:50'));
    expect((await panel()).queue).toHaveLength(0);
    expect((await panel()).note).toContain('10-minute limit');
  });
  it('rejects inaccessible videos and checks age, length, embedding and live status with metadata', async () => {
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(null,{status:403})));
    expect(await videoMetadata(id)).toBeNull();
    vi.stubEnv('YOUTUBE_DATA_API_KEY','fake');
    const entry = { id, snippet:{title:'Title',channelTitle:'A',liveBroadcastContent:'none'},
      status:{uploadStatus:'processed',embeddable:true},contentDetails:{duration:'PT5M'} };
    for (const extra of [{status:{...entry.status,embeddable:false}},{contentDetails:{duration:'PT0S'}},
        {contentDetails:{duration:'PT3M',contentRating:{ytRating:'ytAgeRestricted'}}},
        {snippet:{...entry.snippet,liveBroadcastContent:'live'}}]) {
      vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[{...entry,...extra}]})));
      expect(await videoMetadata(id)).toBeNull();
    }
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({items:[entry]})));
    expect(await videoMetadata(id)).toEqual({title:'Title',author:'A',seconds:300});
  });
});

describe('Spotify and YouTube turns', () => {
  const a = 'A'.repeat(22), b = 'B'.repeat(22);
  const song = (trackId:string, requestedBy = 'dj') => ({trackId, name:trackId, id:trackId, artists:'Artist',
    uri:'spotify:track:'+trackId,durationMs:180000, requestedBy, requestedByDisplay:requestedBy, requestedAt:Date.now()});
  const spotify = (playing=true, id='personal', pos=45000) => {
    const p = snapshot(playing,id,pos);
    p.track.name=id;
    return {...p, repeatState:'off' as const, hasContext:false};
  };
  const playWrites = () => transport.mock.calls.filter(([path])=>path.startsWith('/me/player/play?'));
  const request = () => handleSongRequestAction({action:'request',username:'dj',role:'vip',query:'spotify:track:'+a});
  beforeEach(() => {
    player.mockResolvedValue(spotify());
    transport.mockImplementation(async path => {
      if (path.startsWith('/tracks/')) return Response.json({id:a,uri:'spotify:track:'+a,name:a,artists:[{name:'Artist'}],duration_ms:180000});
      if (path === '/me/player/queue') return Response.json({currently_playing:{id:'personal'},queue:[]});
      return new Response(null,{status:204});
    });
    songStore.__elroySongRequests = emptySongRequestState();
  });

  it('leaves personal music alone until a request arrives, then plays it once before returning', async () => {
    await advanceSongRequests();
    expect(transport).not.toHaveBeenCalled();
    const result = await request();
    expect(result.ok).toBe(true);
    expect(playWrites()).toHaveLength(1);
    expect(JSON.parse(String(playWrites()[0][1]?.body))).toEqual({uris:['spotify:track:'+a]});
    await Promise.all([advanceSongRequests(),advanceSongRequests()]);
    expect(playWrites()).toHaveLength(1);
    const playing = spotify(true,a);
    player.mockResolvedValue(playing);
    expect((await advanceSongRequests()).requestedBy).toBe('dj');
    expect((await songRequestStatus(playing)).votes).toEqual({keep:0,skip:0});
    expect(transport.mock.calls.some(([,init])=>init?.method==='POST')).toBe(false);
  });

  it('preserves the host hold across migration and starts the first song immediately on resume', async () => {
    songStore.__elroySongRequests = {...emptySongRequestState(),held:true,rotation:true};
    delete songStore.__elroySongRequests.direct;
    await request();
    await advanceSongRequests();
    expect(playWrites()).toHaveLength(0);
    await handleSongRequestAction({action:'resume',username:'host'});
    expect(playWrites()).toHaveLength(1);
  });

  it('keeps accepting songs during video playback and goes straight to the next request', async () => {
    const run = await start();
    player.mockResolvedValue(spotify(false));
    expect((await request()).messages[0]).toContain('after YouTube');
    expect(playWrites()).toHaveLength(0);
    await beat('ended',run);
    expect(playWrites()).toHaveLength(1);
    expect(JSON.parse(String(playWrites()[0][1]?.body)).uris).toEqual(['spotify:track:'+a]);
  });

  it('reserves only the clicked video, waits through a request and manual pause, then releases the next song', async () => {
    songStore.__elroySongRequests = {...emptySongRequestState(),show:10,playing:song(a),queue:[song(b,'other')]};
    player.mockResolvedValue(spotify(true,a));
    await pending();
    await beat();
    expect((await panel()).songBusy).toBe(true);
    expect((await play()).ok).toBe(true);
    expect((await panel()).current.waiting).toBe(true);
    vi.stubEnv('NEXT_PUBLIC_BUILD_ID','newbuild');
    expect(await idle('oldbuild')).toBeNull();
    expect(await panel()).toMatchObject({connected:true,current:{waiting:true}});
    await chat('vr',link+id2,'bob');
    expect((await panel()).queue[0].id).toBe(id2);
    await advanceSongRequests();
    expect(await beat()).toBeNull();
    player.mockResolvedValue(spotify(false,a,78000));
    await advanceSongRequests();
    expect(await beat()).toBeNull();
    expect(transport).not.toHaveBeenCalled();
    player.mockResolvedValue(spotify(false,a,0));
    await advanceSongRequests();
    const signal=await beat();
    expect(signal.id).toBe(id);
    await beat('playing',signal.run);
    expect(playWrites()).toHaveLength(0);
    await beat('ended',signal.run);
    expect(await beat()).toBeNull();
    expect(playWrites()).toHaveLength(1);
    expect(JSON.parse(String(playWrites()[0][1]?.body)).uris).toEqual(['spotify:track:'+b]);
  });

  it('can cancel a reserved video and never launches it from a vote', async () => {
    songStore.__elroySongRequests = {...emptySongRequestState(),show:10,playing:song(a)};
    player.mockResolvedValue(spotify(true,a));
    await pending(); await beat(); await play();
    const {run} = (await panel()).current;
    expect(await chat('vr',link+id2)).toContain('added');
    expect(await chat('vr',link+id3)).toContain('2 videos waiting');
    expect(await chat('vrremove','2')).toContain('Removed video #2');
    expect((await panel()).current.waiting).toBe(true);
    await post({action:'stop',run});
    await chat('vrvote','1');
    player.mockResolvedValue(spotify());
    await advanceSongRequests();
    expect(await beat()).toBeNull();
    expect((await panel()).queue[0].id).toBe(id);
    expect(transport).not.toHaveBeenCalled();
  });

  it('protects a second viewer request, manual pauses, offline status and device changes', async () => {
    songStore.__elroySongRequests = {...emptySongRequestState(),show:10,playing:song(a),queue:[song(b)]};
    await advanceSongRequests(spotify(true,a));
    await advanceSongRequests(spotify(false,'personal',60000));
    vi.mocked(activeShowStart).mockResolvedValueOnce(null);
    await advanceSongRequests();
    player.mockResolvedValueOnce({...spotify(),deviceId:'phone'});
    await advanceSongRequests(spotify());
    expect(playWrites()).toHaveLength(0);
    await advanceSongRequests(spotify());
    expect(playWrites()).toHaveLength(1);
  });
  it('releases an unconfirmed start on an idle player without blindly replaying it', async () => {
    player.mockResolvedValue(spotify(false,'personal',0));
    songStore.__elroySongRequests = {...emptySongRequestState(),show:10,queue:[song(a),song(b,'dj2')]};
    transport.mockRejectedValueOnce(new Error('timeout'));
    await advanceSongRequests();
    await advanceSongRequests();
    expect(playWrites()).toHaveLength(1);
    vi.advanceTimersByTime(21000);
    expect((await advanceSongRequests()).messages[0]).toContain('!sr replay');
    await advanceSongRequests();
    expect(playWrites()).toHaveLength(2);
    expect(JSON.parse(String(playWrites()[1][1]?.body)).uris).toEqual(['spotify:track:'+b]);
  });
});
