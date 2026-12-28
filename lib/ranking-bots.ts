// Shared by OBS and the server. Add exact Twitch logins here, in lowercase.
const bots = new Set(['wizebot', 'nightbot', 'streamelements', 'streamlabs', 'moobot', 'fossabot', 'sery_bot']);

export function isRankingBot(login: string) {
  return bots.has(login.trim().replace(/^@/, '').toLowerCase());
}

// Fetch enough rows to fill the board even when old bot scores are still stored.
export const rankingBotCount = bots.size;
