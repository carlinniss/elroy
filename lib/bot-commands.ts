export type BotCommandAudience = 'everyone' | 'mod';

/**
 * Every chat command Elroy handles. The overlay's dispatcher switches on this union, so adding an
 * id here without a handler (or a handler without a docs entry) is a compile error.
 */
export type BotCommandId =
  | 'vr' | 'vrqueue' | 'vrvote' | 'vrremove' | 'vrtop' | 'vskip' | 'fire' | 'trash'
  | 'ranks' | 'bounty' | 'aboutme' | 'commands' | 'stats' | 'followtime' | 'spotlight'
  | 'callme' | 'birthday' | 'favorite' | 'entrance' | 'respect' | 'emotes'
  | 'trivia' | 'leaderboard' | 'answer' | 'records'
  | 'hall' | 'goal' | 'weekly' | 'rival' | 'sucks' | 'keep'
  | 'chips' | 'bjtop' | 'loan' | 'debt' | 'give' | 'season'
  | 'bj' | 'bet' | 'hit' | 'stand' | 'double' | 'table' | 'dare' | 'bjstop'
  | 'roulette' | 'rbet' | 'rtable' | 'rstop'
  | 'pick3' | 'pick4' | 'p3bet' | 'p4bet' | 'p3table' | 'p4table' | 'p3stop' | 'p4stop'
  | 'stream' | 'np'
  | 'mysongs' | 'save' | 'favorites' | 'recent' | 'lastsong' | 'dj' | 'djs' | 'songofthestream'
  | 'sr' | 'queue' | 'wrongsong' | 'srremove' | 'skip' | 'srclear'
  | 'clip' | 'poll' | 'elroyoff';

export type BotCommand = {
  /** Omit only for documentation rows that aren't typed commands (e.g. "Mention Elroy"). */
  id?: BotCommandId;
  command: string;
  aliases?: string[];
  description: string;
  audience?: BotCommandAudience;
  example?: string;
};

export type BotCommandSection = {
  id: string;
  title: string;
  summary?: string;
  commands: BotCommand[];
};

export const BOT_COMMANDS_PAGE_PATH = '/commands';

export const BOT_COMMAND_SECTIONS: BotCommandSection[] = [
  {
    id: 'elroy',
    title: 'Talk to Elroy',
    summary: 'Mention Elroy in Twitch chat to get a reply.',
    commands: [
      {
        command: 'Mention Elroy',
        description: 'Ask Elroy in Twitch chat about the stream title, game, or Spotify.',
        example: 'Elroy what game are we on?',
      },
      { id: 'ranks', command: '!elroyranks', description: 'See the all-time top three. Choose chat, regulars, or trivia.', example: '!elroyranks regulars' },
      { id: 'emotes', command: '!emotes', description: 'See the three most used Twitch emotes, total uses and the date Elroy first saw each one.' },
      { id: 'stats', command: '!elroystats', description: 'Check how long you’ve followed, days in chat, chat points and trivia points. The host and mods can add @viewer.' },
      { id: 'followtime', command: '!followtime', aliases: ['!followage'], description: 'Check your Twitch follow date and how long you’ve been here. The host and mods can add @viewer.', example: '!followtime' },
      { id: 'callme', command: '!callme', description: 'Pick a public nickname for Elroy to use. Use 2–18 letters, numbers, _ or -. Type !callme off to remove it.', example: '!callme Ace' },
      { id: 'birthday', command: '!birthday', description: 'Optional public birthday shoutout when you chat on your birthday. Share only MM/DD, never a year. Your command is public. Type !birthday off to remove the saved date.', example: '!birthday 04/20' },
      { id: 'favorite', command: '!elroyfavorite', description: 'Share a favorite artist or game for public callbacks. Try !elroyfavorite artist Prince. Replace the name with off to remove a favorite.', example: '!elroyfavorite game Tekken' },
      { id: 'entrance', command: '!entrance', description: 'After chatting in five streams, choose vinyl, arcade or royal as your signature entrance line. Type !entrance off to clear it.', example: '!entrance arcade' },
      { id: 'respect', command: '!respect', description: 'Nominate another chatter for Community MVP once per stream. Add welcome, help or fun to say why. Watch for the result on screen at the end.', example: '!respect @viewer help' },
      { id: 'records', command: '!elroyrecords', description: 'Your attendance streak, music, games and personal bests. Add titles to see the titles you’ve earned.', example: '!elroyrecords titles' },
      { id: 'goal', command: '!elroygoal', description: 'Earn 12 crew points together to unlock double trivia points for the rest of the stream. Each viewer can earn four.' },
      { id: 'weekly', command: '!elroyweekly', description: 'See your progress toward this week’s exclusive title. The challenge changes every Monday.' },
      { id: 'rival', command: '!elroyrival', description: 'See your head-to-head trivia and casino results against a viewer.', example: '!elroyrival @viewer' },
      { id: 'hall', command: '!elroyhall', description: 'See permanent Hall of Fame honors. Add a page number for more inductees.' },
      { id: 'spotlight', command: '!elroyspotlight', audience: 'mod', description: 'Celebrate a viewer in chat and on screen.', example: '!elroyspotlight @viewer' },
      { id: 'bounty', command: '!elroybounty', description: 'Start or check the daily team trivia challenge while live. Five wins from at least three players in 45 minutes earns each contributor 100 OG chips.' },
      {
        id: 'aboutme', command: '!aboutme',
        description: 'Elroy tells you what he remembers — trivia wins, subs, mentions, follow tenure.',
      },
      {
        id: 'commands', command: '!elroycommands',
        description: 'Post the link to this full command list in chat.',
      },
    ],
  },
  {
    id: 'trivia',
    title: 'Trivia & leaderboards',
    summary: 'Trivia is off by default — type !trivia in chat to start a round (5-minute answer window with hints).',
    commands: [
      { id: 'answer', command: '!answer', description: 'Send a trivia guess. Your first !answer per round counts toward accuracy. Five rounds qualify you for the all-time accuracy award.', example: '!answer your guess' },
      {
        id: 'trivia', command: '!trivia',
        description: 'Start a trivia round while live. Optional category: cannabis, freaky, or music90s.',
        example: '!trivia · !trivia music90s',
      },
      {
        id: 'leaderboard', command: '!leaderboard',
        aliases: ['!lb'],
        description: 'Show trivia leaders (cannabis, freaky, 90s music).',
      },
      {
        id: 'season',
        command: '!season',
        description: "All-time trivia standings across all categories. Scores never reset each month.",
      },
    ],
  },
  {
    id: 'chips',
    title: 'OG chips (shared bankroll)',
    summary: 'Everyone starts with 1000 play-money chips. Blackjack, roulette, and Pick 3/4 share the same balance.',
    commands: [
      {
        id: 'chips', command: '!chips',
        description: 'Your current chip balance.',
      },
      {
        id: 'bjtop', command: '!bjtop',
        aliases: ['!bjlb'],
        description: 'Chip high-roller leaderboard.',
      },
      {
        id: 'loan', command: '!loan',
        description: '+400 chips, +600 debt. Stackable — Elroy publicly roasts you each time.',
      },
      {
        id: 'debt', command: '!debt',
        description: 'See outstanding loan debt (auto-collected from future winnings).',
      },
      {
        id: 'give',
        command: '!give',
        description: 'Slide chips to another viewer (10–200, once a minute, not while you owe loan debt).',
        example: '!give @homie 50',
      },
    ],
  },
  {
    id: 'blackjack',
    title: 'Blackjack',
    summary: 'Single table — !bj to open or sit, then !bet during the betting window.',
    commands: [
      { id: 'bj', command: '!bj', aliases: ['!blackjack'], description: 'Open the table or take a seat.' },
      { id: 'bet', command: '!bet', description: 'Bet during the betting window (min 10).', example: '!bet 50 · !bet all' },
      { id: 'hit', command: '!hit', aliases: ['!h'], description: 'Draw a card on your turn.' },
      { id: 'stand', command: '!stand', aliases: ['!s'], description: 'Hold your hand on your turn.' },
      { id: 'double', command: '!double', aliases: ['!dd'], description: 'Double down on your first two cards only.' },
      { id: 'table', command: '!table', aliases: ['!bjtable'], description: 'Current table status.' },
      {
        id: 'dare', command: '!dare',
        description: 'Shame ritual for +120 chips when broke (20 min cooldown). Type the assigned line + emotes in chat.',
      },
      { id: 'bjstop', command: '!bjstop', description: 'Cancel table and refund bets.', audience: 'mod' },
    ],
  },
  {
    id: 'roulette',
    title: 'Roulette',
    summary: '!roulette opens 45 seconds of betting — one bet per player per round.',
    commands: [
      { id: 'roulette', command: '!roulette', aliases: ['!spin'], description: 'Open the wheel for betting.' },
      {
        id: 'rbet', command: '!rbet',
        description: 'Bet on red, black, odd, even, or a number 0–36.',
        example: '!rbet red 50 · !rbet 17 100',
      },
      { id: 'rtable', command: '!rtable', aliases: ['!rstatus'], description: 'Roulette round status.' },
      { id: 'rstop', command: '!rstop', description: 'Cancel round and refund bets.', audience: 'mod' },
    ],
  },
  {
    id: 'pick',
    title: 'Pick 3 & Pick 4',
    summary: '60-second betting rounds. Up to 5 bets per player. Combo costs 2× the listed amount.',
    commands: [
      { id: 'pick3', command: '!pick3', aliases: ['!p3'], description: 'Open Pick 3 betting.' },
      { id: 'pick4', command: '!pick4', aliases: ['!p4'], description: 'Open Pick 4 betting.' },
      {
        id: 'p3bet', command: '!p3bet',
        description: 'Pick 3 bet: straight, box, combo, front pair, or back pair.',
        example: '!p3bet straight 420 50 · !p3bet box 247 25',
      },
      {
        id: 'p4bet', command: '!p4bet',
        description: 'Pick 4 bet — adds mid pair.',
        example: '!p4bet straight 1234 25 · !p4bet mid 23 30',
      },
      { id: 'p3table', command: '!p3table', aliases: ['!pick3table'], description: 'Pick 3 status.' },
      { id: 'p4table', command: '!p4table', aliases: ['!pick4table'], description: 'Pick 4 status.' },
      { id: 'p3stop', command: '!p3stop', aliases: ['!pick3stop'], description: 'Cancel Pick 3 and refund.', audience: 'mod' },
      { id: 'p4stop', command: '!p4stop', aliases: ['!pick4stop'], description: 'Cancel Pick 4 and refund.', audience: 'mod' },
    ],
  },
  {
    id: 'stream',
    title: 'Stream & Spotify',
    commands: [
      {
        id: 'stream', command: '!stream',
        aliases: ['!title', '!game', '!category'],
        description: 'Current stream title and game/category.',
      },
      {
        id: 'np', command: '!np',
        aliases: ['!nowplaying', '!song'],
        description: 'Elroy reacts to the current Spotify track (when connected).',
      },
    ],
  },
  {
    id: 'videos',
    title: 'Video requests (YouTube)',
    summary: 'The host presses Play for every video. A video selected during a song request waits for that song to finish. Votes only sort the list.',
    commands: [
      { id: 'vr', command: '!vr', description: 'Send one YouTube link per message. Up to two videos can wait per viewer, five minutes each. Mods can open or close submissions with !vr on or !vr off.', example: '!vr <YouTube link>' },
      { id: 'vrqueue', command: '!vrqueue', description: 'Show queued videos and vote counts. Add a page number for more.' },
      { id: 'vrvote', command: '!vrvote', description: 'Vote for a queued video by number. Voting again moves your vote.', example: '!vrvote 2' },
      { id: 'vrremove', command: '!vrremove', description: 'Withdraw your waiting video. If you have two, add the video number from !vrqueue.', example: '!vrremove 2' },
      { id: 'vskip', command: '!vskip', description: 'Three different viewers can stop the current video.' },
      { id: 'fire', command: '!fire', description: 'Give the playing video a thumbs up.' },
      { id: 'trash', command: '!trash', description: 'Vote down the playing video. Your latest rating counts.' },
      { id: 'vrtop', command: '!vrtop', description: 'See the three top-rated videos and who submitted them.' },
    ],
  },
  {
    id: 'songs',
    title: 'Song requests (Spotify)',
    summary: 'Requests pause offline. Songs get a 60-minute cooldown across releases and a third consecutive song by one artist waits for a change. After 15 minutes, the first requester with five chat messages gets golden priority once per stream.',
    commands: [
      {
        id: 'sr',
        command: '!sr',
        aliases: ['!songrequest'],
        description: 'Request a song by name or Spotify link. If offered matches, reply with just the number within 2 minutes. !sr pick 1 still works. Mods can use !sr off to stop requests, handoffs and voting together. !sr on restores all three. The host can use !sr hold and !sr resume to pause and resume playback and voting while keeping requests open. !sr replay restores a missed request. !sr pin and !sr unpin control the device.',
        example: '!sr Nuthin but a G Thang · !sr https://open.spotify.com/track/…',
      },
      { command: '!sr next', description: 'See the next requests. By default, an eligible request replaces personal music immediately and waits for any song request or video already playing.' },
      { command: '!sr <YouTube link>', description: 'Send a single YouTube video link while requests are open. Elroy looks up the song on Spotify. If the title or artist is unclear, try !sr song title by artist or a Spotify track link.' },
      { command: '!sr dedicate @viewer song by artist', description: 'Add a dedication to the on-screen song card.' },
      { id: 'mysongs', command: '!mysongs', description: 'See your requests, queue positions and estimated waits. Spotify edits can change timing.' },
      { id: 'save', command: '!save', description: 'Bookmark the current stream song in Elroy.' },
      { id: 'favorites', command: '!favorites', description: 'See your last 50 bookmarks, three per page. Try !favorites 2 for more.' },
      { id: 'lastsong', command: '!lastsong', description: 'Identify the previous song played on stream.' },
      { id: 'recent', command: '!recent', description: 'See the last four stream songs.' },
      { id: 'dj', command: '!dj', description: 'Check your all-time keep and skip votes. Your own votes do not count toward DJ scores.' },
      { id: 'djs', command: '!djs', description: 'See the five DJs with the most keep votes minus skips.' },
      { id: 'songofthestream', command: '!songofthestream', description: 'See the leading request by net votes. More keep votes break ties.' },
      { command: '!sr max 5', audience: 'mod', description: 'Set the length limit in minutes (1–60). Use !sr max default to reset.' },
      { command: '!sr limit 2', audience: 'mod', description: 'Set a flat waiting limit per viewer (1–20). Use !sr limit default to restore tier limits.' },
      { command: '!sr theme 90s', audience: 'mod', description: 'Choose 90s by release date, rnb by Spotify genre search, or anything to clear the theme. Applies to new requests.' },
      { command: '!sr shuffle', audience: 'mod', description: 'Mix the waiting line while preserving fair turns and priority requests.' },
      { command: '!sr savequeue', audience: 'mod', description: 'Park the waiting line until !sr loadqueue. Restore into an empty line. Songs sent to Spotify stay there.' },
      { command: '!sr block artist <name>', audience: 'mod', description: 'Block an artist or use !sr block song <title> for all songs with that title. Removes matches from waiting and saved lines. Use !sr unblock artist <name>, !sr unblock song <title> or !sr blocked.' },
      { command: '!sr status', description: 'Check rotation, repeat, shuffle, requests, voting and breaks. While requests are active on stream, Elroy turns repeat off before queueing songs.' },
      { command: '!sr rotation on', audience: 'mod', description: 'Optional playlist rotation puts a personal song between requests. Use !sr rotation off to restore immediate request priority.' },
      { command: '!sr break 15', audience: 'mod', description: 'Pause requests, handoffs and voting for 1–180 minutes. Previous settings return automatically. Use !sr on or !sr off to override the timer.' },
      { command: '!sr protect', audience: 'mod', description: 'Host only. Block skip votes for the current track while requests stay open.' },
      { command: '!sr standby off', audience: 'mod', description: 'Host only. Disable recovery or use !sr standby <Spotify track link> to identify a song Spotify returns to when idle. Elroy excludes that song from requests. If it or a finished request resets to 0:00 with nothing else playing or queued, the next viewer request can start. Mid-song pauses stay paused.' },
      { id: 'queue', command: '!queue', aliases: ['!songlist', '!sq'], description: 'See what\'s up next (🔒 = already sent to Spotify).' },
      { id: 'sucks', command: '!sucks', description: 'Only requests queued by Elroy are up for a vote. Playlist songs are protected. After 30 seconds, 3 or more skip votes with at least two-thirds support will skip the request.' },
      { id: 'keep', command: '!keep', description: 'Vote to keep the current Elroy request. Only your latest vote counts.' },
      { id: 'wrongsong', command: '!wrongsong', description: 'Remove your latest waiting song and immediately correct your request. Once locked in Spotify, it cannot be removed by Elroy.' },
      { id: 'srremove', command: '!srremove', description: 'Remove a request by its number in !queue, or all of a viewer\'s requests.', audience: 'mod', example: '!srremove 2 · !srremove @someone' },
      { id: 'skip', command: '!skip', aliases: ['!skipsong'], description: 'Skip the song that\'s playing.', audience: 'mod' },
      { id: 'srclear', command: '!srclear', description: 'Clear every waiting request.', audience: 'mod' },
    ],
  },
  {
    id: 'mod',
    title: 'Mod & production',
    commands: [
      { id: 'clip', command: '!clip', aliases: ['!clipthat'], description: 'Create a Twitch clip (must be live).' },
      {
        id: 'poll', command: '!poll',
        description: 'Start a channel poll.',
        audience: 'mod',
        example: '!poll Best strain? | OG Kush | Blue Dream',
      },
      { id: 'elroyoff', command: '!elroyoff', description: 'Disconnect Elroy from chat.', audience: 'mod' },
    ],
  },
];

/** Commands mods/broadcaster can still run while a "Shut Elroy Up" full mute is active. */
export const COMMANDS_ALLOWED_WHILE_MUTED = new Set<BotCommandId>(['elroyoff']);

const COMMAND_LOOKUP: Map<string, BotCommandId> = (() => {
  const map = new Map<string, BotCommandId>();
  for (const section of BOT_COMMAND_SECTIONS) {
    for (const cmd of section.commands) {
      if (!cmd.id) continue;
      for (const name of [cmd.command, ...(cmd.aliases ?? [])]) {
        map.set(name.toLowerCase(), cmd.id);
      }
    }
  }
  return map;
})();

export type ParsedChatCommand = {
  id: BotCommandId;
  /** The trigger as typed, lowercased (e.g. "!h" for the hit alias). */
  trigger: string;
  /** Whitespace-split arguments after the trigger. */
  args: string[];
};

/** Resolve "!rbet red 50" → { id: 'rbet', args: ['red', '50'] } using the documented table. */
export function parseChatCommand(message: string): ParsedChatCommand | null {
  const trimmed = message.trim();
  if (!trimmed.startsWith('!')) return null;
  const [head, ...args] = trimmed.split(/\s+/);
  const trigger = head!.toLowerCase();
  const id = COMMAND_LOOKUP.get(trigger);
  return id ? { id, trigger, args } : null;
}

export function formatCommandLabel(command: BotCommand): string {
  if (!command.aliases?.length) return command.command;
  return `${command.command} (${command.aliases.join(', ')})`;
}

export function countBotCommands(audience: 'all' | BotCommandAudience = 'all'): number {
  return BOT_COMMAND_SECTIONS.reduce((total, section) => {
    const cmds = audience === 'all'
      ? section.commands
      : section.commands.filter((cmd) => (cmd.audience ?? 'everyone') === audience);
    return total + cmds.length;
  }, 0);
}

export function buildCommandsPageUrl(origin?: string): string {
  const base = origin?.replace(/\/$/, '') || '';
  return base ? `${base}${BOT_COMMANDS_PAGE_PATH}` : BOT_COMMANDS_PAGE_PATH;
}

const CHAT_HELP_TEASERS = [
  'Chat can start a crew challenge! Type !elroybounty, then !trivia. Win five rounds with at least three different winners before time runs out and each contributor earns 100 OG chips.',
  'Your turn to deal. Type !bj to open blackjack or grab a seat, then !bet 50 when betting opens. On your turn, type !hit for a card or !stand to hold.',
  'Who made you feel welcome? Type !respect @viewer welcome to give them your Community MVP vote. You get one vote per stream.',
  'Who’s been holding down chat since the beginning? Type !elroyranks for chat points, !elroyranks regulars for days chatting, or !elroyranks trivia for trivia points.',
  'Got a music head in the room? Type !trivia music90s to start a round. Type !answer followed by your guess. First correct answer takes the points.',
  'Check !elroyweekly to earn a title. Type !elroyrecords for personal bests or !elroyhall to see the Hall of Fame.',
  'What should I call you? Try !callme Ace or share a favorite with !elroyfavorite game Tekken. After five streams, pick an entrance with !entrance royal.',
  'Unlock double trivia points together! Check !elroygoal for progress or !elroyrival @viewer to see your shared game results.',
  'Anyone can open roulette. Type !roulette, then !rbet red 50 to put 50 play-money chips on red. Type !chips to see your stack.',
  'Feeling lucky? Type !pick3 to open a draw, then !p3bet straight 420 10 to play 420 in that exact order for 10 chips. For four digits, try !pick4 and !p4bet straight 1234 10.',
  'How long have you been with the crew? Type !elroystats to see your follow date, days in chat and all-time points.',
];

export const SONG_REQUEST_INVITE = '🎵 Song requests are open! What do you want to hear? Type !sr song title by artist or !sr followed by a Spotify track link. Check your wait with !mysongs.';

export function buildPeriodicCommandHelpMessage(index: number): string {
  return CHAT_HELP_TEASERS[index % CHAT_HELP_TEASERS.length] + ' • More: !elroycommands';
}

export function buildCommandsChatReply(username: string, url: string): string {
  return `@${username} every command → ${url}`;
}
