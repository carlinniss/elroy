export type ChatPacing = { lastOptional: number; lastViewer: number; messages: number };

export function allowOptionalPost(
  pace: ChatPacing,
  now: number,
  lastPost: number,
  playing: boolean,
  welcome = false,
) {
  if (playing || now - lastPost < 20_000 || now - pace.lastOptional < 240_000) return false;
  if (now - pace.lastViewer > 300_000 || pace.messages < (welcome ? 1 : 3)) return false;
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
