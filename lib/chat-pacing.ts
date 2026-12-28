export type ChatPacing = { lastOptional: number; lastViewer: number; messages: number };
export const CHAT_INTERVAL_MS = 4 * 60_000;

export function allowOptionalPost(
  pace: ChatPacing,
  now: number,
  lastPost: number,
  playing: boolean,
  minimumMessages = 3,
) {
  if (playing || now - lastPost < 20_000 || now - pace.lastOptional < CHAT_INTERVAL_MS) return false;
  if (now - pace.lastViewer > CHAT_INTERVAL_MS || pace.messages < minimumMessages) return false;
  pace.lastOptional = now;
  pace.messages = 0;
  return true;
}

// Combine short table results while retaining the entire turn and payout information.
export function groupGameLines(lines: string[]) {
  const posts: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const previous = posts.at(-1);
    if (previous && previous.length + line.length <= 465) posts[posts.length - 1] += ' • ' + line;
    else posts.push(line);
  }
  return posts;
}
