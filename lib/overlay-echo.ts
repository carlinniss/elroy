import type { Spotlight } from '@/lib/viewer-spotlight';
import type { ViewerRanks } from '@/lib/viewer-ranks';
import type { emoteBoard } from '@/lib/emote-counts';
import { clampReplyLength, MAX_TWITCH_CHAT_CHARS } from '@/lib/chat-reply';
import { isSafeToPost } from '@/lib/output-guard';
import { CHAT_INTERVAL_MS } from '@/lib/chat-pacing';

export type RankCard = {
  title: string;
  rows: ViewerRanks['chat'];
  goal?: string;
  mvpLead?: string;
  emotes?: Awaited<ReturnType<typeof emoteBoard>>;
};

export type BoardHistory = Record<string, { at: number; line: string }>;

export function boardLine(card: RankCard) {
  if (card.emotes) {
    const { label, top, total } = card.emotes;
    return top.length ? label + ' • ' + total + ' total • ' + top.map(e => e.name + ' ×' + e.count).join(' · ') : '';
  }
  if (card.goal) return ['Crew goal • ' + card.goal, card.mvpLead && card.mvpLead + ' • !respect @viewer'].filter(Boolean).join(' | ');
  if (!card.rows.length) return '';
  return card.title + ' all time · ' + card.rows.map((row, i) => (i + 1) + '. ' + row.username + ' (' + row.score + ')').join(' · ');
}

export function spotlightLine(card: Spotlight) {
  const title = card.title;
  const lead = title && title !== 'Welcome' ? '🎉 ' + title + ' · @' + card.username : '🎉 Big love to @' + card.username + '!';
  const follow = card.tenure && !card.detail.includes(card.tenure) && 'Following for ' + card.tenure + '!';
  return [lead, card.signature, card.detail, follow].filter(Boolean).join(' ');
}

// A board may take at most every other optional slot. Unchanged standings
// don't get read again simply because the overlay rotated back to them.
export function screenEcho(
  spotlight: Spotlight | null, board: RankCard | null, history: BoardHistory, now: number,
) {
  if (spotlight) {
    if (spotlight.quiet) return;
    const line = spotlightLine(spotlight);
    if (isSafeToPost(line)) return { line: clampReplyLength(line, MAX_TWITCH_CHAT_CHARS) };
    return;
  }
  if (!board) return;
  const key = board.emotes ? 'emotes' : board.title;
  const line = boardLine(board);
  const prior = history[key];
  if (!line || !isSafeToPost(line) || prior?.line === line) return;
  if (Object.values(history).some(h => now - h.at < 2 * CHAT_INTERVAL_MS)) return;
  if (prior && now - prior.at < 15 * 60_000) return;
  return { key, line: clampReplyLength(line, MAX_TWITCH_CHAT_CHARS) };
}

export function closingAwards(cards: (Spotlight | undefined)[]) {
  const lines = cards.filter((c): c is Spotlight => !!c && isSafeToPost(c.username + ' ' + c.detail))
    .map(c => c.title + ' · @' + c.username + ' ' + c.detail);
  return lines.length ? clampReplyLength('🏆 ' + lines.join(' | '), MAX_TWITCH_CHAT_CHARS) : '';
}
