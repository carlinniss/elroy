export type SongPickMenu = { count: number; expires: number };

// Only claim standalone numbers that this viewer was actually offered.
// Everything else continues through normal chat, including trivia and games.
export function songPickReply(menus: Map<string, SongPickMenu>, username: string, text: string, now = Date.now()) {
  const number = text.trim();
  if (!/^[1-3]$/.test(number)) return;
  const login = username.trim().toLowerCase();
  const menu = menus.get(login);
  if (!menu) return;
  if (menu.expires <= now) {
    menus.delete(login);
    return;
  }
  if (Number(number) > menu.count) return;
  // Consume immediately so two fast replies can't queue the same pick twice.
  menus.delete(login);
  return '!sr pick ' + number;
}
