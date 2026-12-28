import { describe, expect, it } from 'vitest';
import { matchesVideo, videoSong, youtubeVideoId } from '@/lib/youtube-request';

const id = 'aB1_-345678';
describe('YouTube song metadata', () => {
  it.each([
    'https://www.youtube.com/watch?list=abc&v=' + id + '&t=1',
    'youtu.be/' + id + '?si=foo', 'https://music.youtube.com/watch?v=' + id,
    'https://m.youtube.com/shorts/' + id, 'https://youtube.com/embed/' + id,
  ])('extracts only the video ID from %s', link => expect(youtubeVideoId(link)).toBe(id));
  it.each(['https://youtube.com.example.org/watch?v=' + id, 'youtube.com/playlist?list=' + id,
    'https://youtube.com/watch?v=bad', 'see https://youtu.be/' + id, 'https://youtu.be/' + id + '/another',
  ])('ignores other URLs and ordinary conversation: %s', link => expect(youtubeVideoId(link)).toBeNull());
  it('reads artist-first, Topic and VEVO labels and strips promo text', () => {
    const song = { artist: 'The Trees', title: 'New Light' };
    expect(videoSong('The Trees — New Light (Official Music Video) [4K]', 'Label')).toEqual(song);
    expect(videoSong('New Light (feat. Pat)', 'The Trees - Topic')).toEqual(song);
    expect(videoSong('New Light (Lyrics)', 'The TreesVEVO')).toEqual(song);
    expect(videoSong('New Light by The Trees', 'Label')).toEqual(song);
    expect(matchesVideo(song, { name: 'New Light (feat. Pat)', artists: [{name:'The Trees'}] })).toBe(true);
    expect(matchesVideo(song, { name: 'New Light', artists: [{name:'Another Band'}] })).toBe(false);
    expect(matchesVideo(song, { name: 'New Light (Remix)', artists: [{name:'The Trees'}] })).toBe(false);
    expect(videoSong('The Trees - New Light [Reaction]', 'Host')).toBeNull();
  });
});
