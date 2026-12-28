import { describe, expect, it } from 'vitest';
import { CHAT_INTERVAL_MS, allowOptionalPost } from '@/lib/chat-pacing';
import { boardLine, closingAwards, screenEcho, type RankCard } from '@/lib/overlay-echo';

const now = Date.parse('2026-12-28T17:00:00Z');
const chat: RankCard = { title: 'Chat points', rows: [{ username: 'ace', score: 20 }, { username: 'jules', score: 12 }] };

describe('visible overlay highlights', () => {
  it('uses the visible spotlight first and never reads a board hidden by a silent or manual card', () => {
    const welcome = { username: 'jules', title: 'Channel OG', signature: 'Player one is back!', detail: 'Following for 5 years 3 days!' };
    const line = screenEcho(welcome, chat, {}, now)?.line;
    expect(line).toContain('@jules');
    expect(line).toContain('Player one is back!');
    expect(line).toContain('5 years 3 days');
    expect(line).not.toContain('Chat points');
    expect(screenEcho({ ...welcome, quiet: true }, chat, {}, now)).toBeUndefined();
    expect(screenEcho(null, null, {}, now)).toBeUndefined();
  });

  it('skips repeats and gives ordinary conversation a turn between rotating reports', () => {
    const previous = { 'Chat points': { line: boardLine(chat), at: now } };
    const goal = { title: 'Crew goal', rows: [], goal: '9/12 for double trivia points!', mvpLead: 'MVP leader · @jules' };
    expect(screenEcho(null, chat, previous, now + 3600000)).toBeUndefined();
    expect(screenEcho(null, goal, previous, now + CHAT_INTERVAL_MS)).toBeUndefined();
    const update = screenEcho(null, goal, previous, now + 2 * CHAT_INTERVAL_MS);
    expect(update?.line).toContain('9/12');
    expect(update?.line).toContain('MVP leader · @jules');
    const changed = { ...chat, rows: [{ username: 'ace', score: 45 }] };
    expect(screenEcho(null, changed, previous, now + 10 * 60000)).toBeUndefined();
    expect(screenEcho(null, changed, previous, now + 15 * 60000)?.line).toContain('ace (45)');
  });

  it('reads the top emotes and uses the same four-minute limit for spotlights and conversation', () => {
    const board = { title: 'Emotes used since today', rows: [], emotes: {
      label: 'Emotes used since today', total: 12, message: '', top: [{ name: 'LUL', id: '1', count: 8, first: '2026-12-28' }],
    }};
    expect(screenEcho(null, board, {}, now)?.line).toBe('Emotes used since today • 12 total • LUL ×8');
    const pace = { lastOptional: 0, lastViewer: now, messages: 1 };
    expect(allowOptionalPost(pace, now, 0, false, 1)).toBe(true);
    pace.messages = 10;
    expect(allowOptionalPost(pace, now + 239999, 0, false, 1)).toBe(false);
    expect(allowOptionalPost(pace, now + 240000, 0, true, 1)).toBe(false);
    expect(allowOptionalPost(pace, now + 240000, 0, false, 1)).toBe(true);
  });

  it('combines end cards into one bounded message and omits missing results', () => {
    const result = closingAwards([{ username: 'ace', title: 'Viewer of the Stream', detail: 'Thanks!' }, undefined,
      { username: 'kid', title: 'Song of the Stream', detail: 'A song '.repeat(100) }]);
    expect(result).toContain('Viewer of the Stream · @ace');
    expect(result).toContain('Song of the Stream · @kid');
    expect(result.length).toBeLessThanOrEqual(480);
    expect(closingAwards([undefined])).toBe('');
  });
});
