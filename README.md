# Elroy — The Wise OG Twitch Bot

Elroy is an AI-driven Twitch chat bot and OBS overlay. He listens for mentions, subs, bits, raids, and follows; responds in Twitch chat via Gemini or OpenAI; runs trivia and casino games on shared play-money chips; and ships a transparent browser overlay for stream production.

## Features

* **Twitch chat** — `tmi.js` IRC plus Helix for sends, announcements, and mod actions.
* **AI personality** — Google Gemini (`gemini-2.5-flash-lite` by default) for mentions, check-ins, celebrations, and `!aboutme`.
* **Trivia** — On demand only: chat types **`!trivia`** to start a round (cannabis / freaky / 90s music). Curated bank + optional Gemini generation; category intros match the question topic.
* **Casino games** — Blackjack, roulette, and Pick 3 / Pick 4 on one **1000 OG chip** bankroll (Redis-backed in production).
* **Viewer memory** — `!aboutme` recalls trivia wins, subs, mentions, and **how long you've been following**.
* **Stream awareness** — Title, game/category, viewer count (polled every **15s** from Twitch API); reacts to Spotify track changes; periodic command reminders every **7 minutes**.
* **Mod tools** — Raid shoutouts, `!clip`, `!poll`, colored chat announcements (trivia, games, hints).
* **Events** — Follows, subs, gifts, bits, raids, highlighted messages, channel updates (EventSub + IRC where applicable).
* **Overlay** — Transparent Next.js page for OBS; live prompt control panel for the broadcaster.

## Tech stack

* **Framework:** Next.js 15 (App Router)
* **Language:** TypeScript
* **AI:** Google Generative AI via `@ai-sdk/google`
* **Chat:** TMI.js + Twitch Helix
* **State:** Upstash Redis (trivia scores, games, user memory, live directives) — in-memory fallback locally

## Self-hosting on a VPS (Docker)

`docker compose up -d --build` runs the app, a local Redis (behind an Upstash-compatible REST shim),
HTTPS via Caddy, and a worker that advances the Spotify request queue.
Step-by-step with every key: [deploy/SETUP-GUIDE.md](deploy/SETUP-GUIDE.md). Server details: [deploy/VPS.md](deploy/VPS.md). Every setting is listed in [.env.example](.env.example).

## Development

```powershell
npm install
npm test          # unit tests (vitest): commands, mentions, games, guardrail, prompts
npm run typecheck
```

## Installation

1. **Clone and install**
   ```powershell
   git clone https://github.com/carlinniss/elroy.git
   cd elroy
   npm install
   ```

2. **Environment** — create `.env.local` (see [Environment variables](#environment-variables)).

3. **Run**
   ```powershell
   npm run dev
   ```

4. Open `http://localhost:3000?controlKey=YOUR_ELROY_CONTROL_SECRET`, wait for Elroy to connect, and mention Elroy in chat — he's listening.

## Environment variables

### Required (core)

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_TWITCH_CHANNEL` | Your Twitch channel login (no `#`) |
| `ELROY_CONTROL_SECRET` | Long random string — overlay URL + API auth |
| `TWITCH_BOT_OAUTH_TOKEN` | Bot account OAuth token (chat send/read) |
| `TWITCH_OAUTH_TOKEN` | Broadcaster or mod token (Helix, EventSub, follows) |
| `TWITCH_CLIENT_ID` | Twitch application Client ID |
| `TWITCH_CLIENT_SECRET` | Twitch application Client Secret |
| `GOOGLE_GENERATIVE_AI_API_KEY` | [AI Studio](https://aistudio.google.com/) key for chat / aboutme / optional trivia generation |

### Recommended (production)

| Variable | Purpose |
| --- | --- |
| `TWITCH_BOT_USERNAME` | Bot login (defaults from token validation if omitted) |
| `TWITCH_EVENTSUB_SECRET` | 10–100 char secret for EventSub HMAC (raids, follows, subs, polls, etc.) |
| `KV_REST_API_URL` + `KV_REST_API_TOKEN` | Upstash Redis (or `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`) |

Without Redis, trivia scores, casino tables, and user memory reset when the serverless instance cold-starts.

### Optional

| Variable | Purpose |
| --- | --- |
| `GOOGLE_GENERATIVE_AI_MODEL` | Override Gemini model (default `gemini-2.5-flash-lite`) |
| `NEXT_PUBLIC_STREAMER_DISPLAY_NAME` / `STREAMER_DISPLAY_NAME` | Streamer display name Elroy should use for the broadcaster (default `DTLDabs`) |
| `OPENAI_API_KEY` | OpenAI API key for the optional chat brain |
| `TRIVIA_DISABLE_GEMINI` | Set `true` to use only the static trivia bank |
| `TWITCH_EVENTSUB_CALLBACK` | Public HTTPS URL for EventSub (defaults to `https://<VERCEL_URL>/api/twitch/eventsub`) |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` / `SPOTIFY_REDIRECT_URI` | Spotify now-playing integration |

### Twitch tokens

Paste the access token only — the `oauth:` prefix is optional.

**Bot account** (`TWITCH_BOT_OAUTH_TOKEN`): needs chat read/write scopes. Elroy should be **modded on your channel** so he can send announcements, shoutouts, clips, and polls.

**Broadcaster/mod token** (`TWITCH_OAUTH_TOKEN`): used for follows, bits, EventSub, and mod Helix calls. Typical scopes include `chat:read`, `chat:edit`, `moderator:read:followers`, `channel:manage:polls`, `clips:edit`, `moderator:manage:announcements`, `moderator:manage:shoutouts`, `bits:read`.

## Configuration notes

### Gemini billing

Chat and `!aboutme` use Gemini. Default model is **`gemini-2.5-flash-lite`**. Override with `GOOGLE_GENERATIVE_AI_MODEL`.

Trivia draws from **`lib/trivia-bank.ts`** + **`lib/trivia-bank-extra.ts`** (175+ curated questions). When `TRIVIA_DISABLE_GEMINI` is not set, Gemini may generate fresh questions with category validation so intros match content.

Stay under provider rate limits on free tier (~15 req/min). Prepaid: add credits in AI Studio → Billing.

### API surface

Key routes under `app/api/`: `chat`, `trivia/*`, `blackjack/*`, `roulette/*`, `pick-numbers/*`, `twitch/*`, `spotify/*`, `users/aboutme`, `bot/session`.

---

## Chat commands

### Talk to Elroy

| Command | Who | What |
| --- | --- | --- |
| Mention Elroy | Everyone | Say his name in chat — he responds. Ask about the stream title/game or Spotify. |
| `!aboutme` | Everyone | Elroy reads what he remembers (trivia wins, subs, mentions, follow tenure). |
| `!elroycommands` | Everyone | Link to the full command list page (`/commands`). |

Elroy ignores his own messages and won't reply to his opening lines or system broadcasts.

### Trivia & leaderboards

| Command | Who | What |
| --- | --- | --- |
| `!trivia` | Everyone | Start a trivia round (optional: `cannabis`, `freaky`, `music90s`). Off until someone asks. |
| `!leaderboard` / `!lb` | Everyone | Trivia leaders (cannabis / freaky / 90s). |
| `!season` | Everyone | Top five all-time trivia scores across categories. |

Categories: **cannabis**, **freaky**, **90s music** — intro emoji/text matches the actual question.

### Casino — shared OG chips

Everyone starts with **1000 chips**. Blackjack, roulette, and Pick 3/4 share the same balance and leaderboard (`!bjtop` / `!bjlb`). Loan debt auto-collects from future winnings.

#### Blackjack

| Command | What |
| --- | --- |
| `!bj` / `!blackjack` | Open table / take a seat |
| `!bet <amount>` / `!bet all` | Bet during betting window (min 10) |
| `!hit` / `!h` · `!stand` / `!s` · `!double` / `!dd` | Play your hand |
| `!table` / `!bjtable` | Table status |
| `!chips` | Your balance |
| `!dare` | Shame ritual for +120 chips (20m cooldown) |
| `!loan` | +400 chips, +600 debt (stackable — Elroy roasts you each time) |
| `!debt` | Outstanding loan |
| `!bjtop` / `!bjlb` | Chip high rollers |
| `!give @user <10-200>` | Send chips to someone (once a minute, not while you owe loan debt) |
| `!bjstop` | **Mod** — cancel table, refund bets |

#### Roulette

| Command | What |
| --- | --- |
| `!roulette` / `!spin` | Open 45s betting |
| `!rbet <choice> <amount>` | One bet per round: `red`, `black`, `odd`, `even`, `0`–`36` |
| `!rtable` / `!rstatus` | Status |
| `!rstop` | **Mod** — cancel and refund |

Payouts: **2×** on color/odd/even, **36×** on a single number.

#### Pick 3 / Pick 4

| Command | What |
| --- | --- |
| `!pick3` / `!p3` · `!pick4` / `!p4` | Open 60s betting |
| `!p3bet` / `!p4bet <type> <num> <amt>` | Place a bet (up to **5** per player per round) |
| `!p3table` · `!p4table` | Status |
| `!p3stop` · `!p4stop` | **Mod** — cancel and refund |

**Bet types:** `straight` (exact order) · `box` (any order) · `combo` (straight+box, costs **2×**) · `front` / `back` pair (2 digits) · `mid` pair (**Pick 4 only**)

Aliases: `s`, `b`, `c`, `fp`, `bp`, `mp`.

Example: `!p3bet straight 420 50` · `!p4bet box 1234 25`

### Stream info & Spotify

Viewers can request a track with `!sr song by artist` or paste a Spotify track link after `!sr`. If several recordings match, the requester has two minutes to reply with just the offered number (`1`, `2`, or `3`). The full `!sr pick 1` command also works. Use `!queue` to see what is playing, what Elroy has already sent to Spotify, and whose turn is coming up.

With requests enabled, personal playback continues until an eligible request arrives. Elroy starts that request immediately on the active stream device. The next request waits for a playing request or video. A manual pause mid-song stays paused. `!sr rotation on` restores the optional playlist rotation. `!sr rotation off` returns to immediate request priority.

The host or a mod can type `!sr off` to close viewer requests, pause handoffs and stop skip voting together. `!sr on` restores all three, including after a manual hold. Waiting songs keep their place. Anything already sent to Spotify stays in its queue.

Use `!sr break 15` for a 15-minute pause. The host or a mod can choose 1–180 minutes. The previous settings return automatically unless you override the timer with `!sr on` or `!sr off`. Anyone can check `!sr status` for the countdown, queue and voting state. The host can use `!sr protect` to block skip votes until the song changes.

While Spotify is playing on the stream computer, the broadcaster can type `!sr pin` to tie requests to that device. Use `!sr hold` and `!sr resume` to pause and resume handoffs and voting while still accepting requests. Use `!sr replay` to bring the last missed request back to the front of Elroy's line.

### All-time ranks and daily bounty

Chat points, distinct days in chat and trivia points carry forward indefinitely. Add bot logins to `lib/ranking-bots.ts` to exclude them from new scores and hide previous entries. Chat and regulars boards import retained scores once. Trivia combines the three permanent category boards. Weekly challenges, daily bounties and stream awards still run on their own schedules.

Use `!callme Ace`, `!elroyfavorite artist Prince` or `!elroyfavorite game Tekken` to personalize public greetings. The optional `!birthday MM/DD` command is public. Only share a month and day. After chatting in five streams, use `!entrance vinyl`, `arcade` or `royal`. Replace a saved value with `off` to remove it. Nominate one other chatter per stream with `!respect @viewer`, optionally followed by `welcome`, `help` or `fun`.

Use `!emotes` for the top three Twitch emotes, first-use dates and total uses. Counts start when tracking is enabled and cover ordinary messages received by the connected overlay. Repeated uses count individually. Elroy and known bots are excluded. The tally stores emote IDs, names, dates and counts. Temporary message IDs prevent duplicates.

Support reminders use an existing optional chat slot after 20 minutes of active streaming, at most twice per stream and at least one hour apart. Elroy only asks for his own gift sub after a verified negative subscription check, at most once per week.

Use `!elroygoal` to see the crew’s progress. The first chat appearance, each round with an explicit trivia guess, each requested song played and each completed casino round earn one point each, capped at four per viewer. At 12 points, new trivia rounds pay double for the rest of this stream.

`!elroyweekly` shows the rotating challenge and your progress. It changes on Monday in the channel timezone. Earned titles stay in `!elroyrecords titles`. Check `!elroyhall` for lifetime honors. Use `!elroyrival @viewer` to compare shared rounds. A trivia winner beats each other player who used `!answer`. Casino rounds compare net chips after adding up all bets for each player.

During live playback, vote with `!sucks` or `!keep`. Three distinct skip votes and at least two-thirds support advance Spotify. The latest vote per viewer counts. Voting only applies to confirmed viewer requests. Use `!sr hold` to pause voting and handoffs, then `!sr resume` to restore them. Voting closes in the final six seconds of a song.

Optional remarks, welcomes and reminders share a four-minute gap and pause during active games. Elroy uses the existing greeting or an entrance card for occasional highlights from a returning viewer’s previous visit.

Type `!elroystats` for your Twitch follow date and all-time scores. The host and mods can use `!elroyspotlight @viewer` to share them in chat and on screen for 12 seconds. Entrances and milestones share a limit of two automatic chat shoutouts per viewer per channel day with at least 7½ minutes between shoutouts across the channel. Additional arrivals can get a silent card every two minutes.

`!elroyrecords` shows attendance, streaks, songs played, games and support. Add `titles` to see your earned titles. One message during a live stream counts as attendance. Early arrivals are in the first ten minutes. Night Owl credits the final ten minutes of broadcasts lasting at least twenty minutes. The first recorded chat date starts with this release. Elroy awards Viewer of the Stream for participation across categories and recognizes new all-time leaders on screen.

Use `!answer your guess` during trivia. The first explicit guess per player per round counts toward accuracy. Five scored rounds qualify for the all-time accuracy award. Later guesses and ordinary correct chat messages can still win. The question stays on screen with a timer, instructions and hints until the round ends.

Elroy invites chat to request music when Spotify is playing and the request queue is ready. While requests stay open, a music invite takes the place of a regular help reminder about every 21 minutes.

Type `!elroyranks chat`, `!elroyranks regulars`, or `!elroyranks trivia` for the top three by chat activity, distinct chat days, or trivia points. Elroy rotates these boards on the OBS overlay. Add `ranks=off` to the browser source query string to hide them.

During a stream, anyone can type `!elroybounty` to open the daily crew challenge or check progress. Win five trivia rounds together in 45 minutes with at least three different winners. Each contributing winner earns 100 OG chips.

### Stream lookup

| Command | Who | What |
| --- | --- | --- |
| `!stream` / `!title` / `!game` / `!category` | Everyone | Current title and game |
| `!np` / `!nowplaying` / `!song` | Everyone | Elroy reacts to the current Spotify track |

### Mod & production

| Command | Who | What |
| --- | --- | --- |
| `!clip` / `!clipthat` | Everyone | Create a Twitch clip (needs live + `clips:edit`) |
| `!poll Question? \| A \| B [| C]` | **Mod** | Start a 90s channel poll |
| `!elroyoff` | Broadcaster/mod | Disconnect bot from chat |

### Automatic (no command)

* **Raids** — Elroy hypes the raider and sends a **raid shoutout** when mod credentials allow.
* **Follows / subs / bits** — Twitch chat celebrations; richer sub/follow data when available.
* **Highlighted messages** — Treated as notable chat (not spam).
* **Command list** — Live docs at **`/commands`** (mobile-friendly). Elroy posts the link every **7 minutes** while live; type `!elroycommands` anytime for the URL.
* **Stream check-ins** — Periodic banter about viewer count and stream status (~15 min).
* **Channel-point rewards** — create **Roast Me** and **Ask Elroy** rewards with *Require viewer to enter text* on. Elroy roasts the redeemer, or answers their question in chat. They're found by title when `TWITCH_OAUTH_TOKEN` has `channel:read:redemptions`, or you can set `ELROY_REWARD_ROAST_ID` / `ELROY_REWARD_ASK_ID`.
* **Memory in replies** — when a regular mentions him, Elroy may bring up one thing he knows about them (sub tenure, trivia wins, how often they talk to him).
* **Guardrail** — every AI line is checked for slurs and hate speech before it's posted. If a viewer baits him, he regenerates or deflects.

---

## Live prompt control (broadcaster)

1. Keep `ELROY_CONTROL_SECRET` configured on the server. The OBS overlay still uses its existing URL.
2. On the stream PC double-click **Elroy Control** or run `scripts/open-control.ps1`. It uses the existing Elroy SSH key to open Videos with a one-use sign-in link that expires in 60 seconds. Bookmark **`/control`** in that browser. Browser access lasts 90 days or until **Setup → Sign out of this browser**. Redis and HTTPS are required.
3. Keep the OBS browser source open — directives poll Redis every ~12s.

| Mode | What it does |
| --- | --- |
| **Sticky** | Stays active until removed; woven into banter and check-ins. |
| **Next response** | Injected once on Elroy's next AI line, then cleared. |
| **Push now** | Immediate Twitch chat response (~12s). |

---

## Spotify (now playing)

1. Create a [Spotify Developer app](https://developer.spotify.com/dashboard) with redirect URI `https://your-site.vercel.app/api/spotify/callback`.
2. Set `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, and optional `SPOTIFY_REDIRECT_URI`.
3. On **`/control`**, click **Connect Spotify account**.
4. While live, Elroy polls every ~10s and comments when the track changes (smoke/sex ratings, hot takes).

Chat: `!np`, `!nowplaying`, or `!song` for an on-demand take.

---

## YouTube video requests

1. In the private control panel, go to **Videos → Copy OBS source URL**. Add that URL to a separate, visible OBS Browser Source at 1280 × 720. Keep the existing Elroy overlay running. The video source stays transparent between picks. Keep its URL private.
2. Open submissions in the panel or with `!vr on`. They start closed. The host and mods can use `!vr off` to close intake while retaining the queue. Invitations share the normal chat pacing.
3. Viewers send `!vr <YouTube link>` in Twitch chat while live. Each viewer can have two videos waiting, up to 10 minutes each. Use `!vrremove 2` to withdraw video #2. A bare YouTube link still follows the existing Spotify request rules.
4. **Preview privately** is optional and starts muted. Keep the panel and preview audio outside the OBS capture. The optional server-only `YOUTUBE_DATA_API_KEY` lets Elroy screen duration, age restrictions, live broadcasts and embedding before listing. Without it, Elroy looks for the runtime on the public YouTube listing. Preview or playback checks any missing duration. Elroy rejects videos over 10 minutes and tells the requester in chat.
5. `!vrqueue` lists requests immediately. `!vrvote 2` moves a vote to submission #2. Votes only sort the list. The host must click **Play on stream** for each video. **Play after song** reserves that exact video until the current song request finishes. Cancel the selection to return it to the queue. Both the stream and video source must be active.
6. Rate with `!fire` or `!trash`. Three distinct `!vskip` votes or **Stop video** ends the pick. No next video starts automatically. `!vrtop` credits the submitters of the highest net-rated videos.

Elroy holds song handoffs and pauses active Spotify playback for the video. After the player clears, waiting songs have priority. Otherwise Elroy resumes only the personal track and device it paused, provided the position still matches. A failed start returns the video to the queue. If OBS loses its connection, the source clears and the listener checks for recovery.

## OBS setup

1. Add a **Browser Source**.
2. URL: `https://your-site.vercel.app/embed/YOUR_ELROY_CONTROL_SECRET` (or local `http://localhost:3000/embed/...`).
   Add `?hud=off` to hide the diagnostics box on stream, or `?widgets=off` to hide the on-screen trivia/table/now-playing cards.
3. Match canvas size (e.g. 1920×1080).

---

## License

MIT — use it, flip it, rip it.
