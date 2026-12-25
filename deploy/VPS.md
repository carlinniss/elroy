# Running Elroy on a VPS (Docker)

> **First time?** [SETUP-GUIDE.md](SETUP-GUIDE.md) walks through getting every API key and token, step by step.

The VPS runs the Twitch chat bot, OBS overlay, Redis, Caddy, and a Spotify request worker.

```
            ┌──────────── your VPS ─────────────────────────────────────────┐
 Twitch ◀──▶│ caddy (HTTPS) ──▶ app (Next.js: overlay, /control, API)       │
 EventSub   │                     │                                        │
            │                     ├──▶ redis-rest ──▶ redis (chips, trivia,  │
            │                     │                  memory, directives)   │
            | listener polls /api/spotify/requests every 5 seconds        |
            └───────────────────────────────────────────────────────────────┘
 OBS (your PC): Browser Source → https://<domain>/embed/<ELROY_CONTROL_SECRET>
```

## 1. Server

Any small Linux VPS works: 1 vCPU / 1–2 GB RAM (Hetzner CX22, DigitalOcean $6–12, Linode, etc.).

1. Point a domain at it: an `A` record like `elroy.yourdomain.com → <server IP>`.
2. Install Docker:
   ```bash
   curl -fsSL https://get.docker.com | sh
   ```
3. Open ports **80** and **443** (TCP) in the provider's firewall.

## 2. Install

```bash
git clone https://github.com/carlinniss/elroy.git
cd elroy
cp .env.example .env
nano .env        # fill in everything marked REQUIRED
docker compose up -d --build
```

Caddy fetches the HTTPS certificate on the first request (give it ~30s). Check it:

```bash
curl https://elroy.yourdomain.com/api/version
docker compose logs -f app listener
```

## 3. Point Twitch, Spotify and OBS at the new URL

| Where | Set to |
| --- | --- |
| Twitch dev console → your app → OAuth Redirect URLs | keep whatever you use for token generation |
| EventSub callback | automatic: `https://<ELROY_DOMAIN>/api/twitch/eventsub` (re-subscribed when Elroy starts) |
| Spotify dashboard → Redirect URI | `https://<ELROY_DOMAIN>/api/spotify/callback`, then reconnect Spotify from `/control/<secret>` |
| OBS Browser Source URL | `https://<ELROY_DOMAIN>/embed/<ELROY_CONTROL_SECRET>` |

Overlay URL options: add `?hud=off` to hide the diagnostics box on stream, `?widgets=off` to hide the
trivia/tables/now-playing cards.

## 4. Spotify request worker

The Compose service named **listener** advances the Spotify request queue and logs songs while OBS is closed.

## 5. Updating

```bash
cd elroy && git pull
ELROY_BUILD_ID=$(git rev-parse --short HEAD) docker compose up -d --build
```

The overlay spots the new build id and reloads itself, but **only when the stream is offline**, so a
bad deploy can't take Elroy down mid-show. To take an update live right away, refresh the OBS
browser source.

## 6. Backups

All state lives in the `redis-data` volume (chips, trivia scores, viewer memory, directives):

```bash
docker compose exec redis redis-cli SAVE
docker run --rm -v elroy_redis-data:/data -v "$PWD":/backup alpine tar czf /backup/redis-$(date +%F).tgz -C /data .
```

### Moving existing Upstash data over (optional)
Chips and scores from the Vercel/Upstash setup don't migrate by themselves. The simplest route is
`redis-cli --rdb` against your Upstash instance (see Upstash's "Migrate" docs), then copy the dump
into the `redis-data` volume before the first `docker compose up`.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Caddy can't get a certificate | DNS A record points at this server; ports 80/443 open |
| Overlay says "Control key rejected" | `/embed/<secret>` matches `ELROY_CONTROL_SECRET` in `.env` |
| Raids/subs don't trigger | `TWITCH_EVENTSUB_SECRET` is set; `docker compose logs app \| grep -i eventsub` |
| Chips reset after a restart | the `redis-data` volume was removed (`docker compose down -v` deletes it) |

---

## Next step: a brain that doesn't live in OBS (plan, not built yet)

Elroy's logic still runs inside the OBS browser source: chat reading, games, prompts. If OBS or
that source dies, Elroy goes down with it. Now that there's an always-on server, the move is:

1. **Brain service** (new container): connect to chat with `tmi.js` in Node, subscribe to EventSub
   over WebSocket, and run the command router (`lib/bot-commands.ts`), prompts
   (`lib/elroy-prompts.ts`), games and memory server-side. Those modules are now framework-free, so
   they port as-is.
2. **Overlay page**: Display the current stream widgets.
3. The overlay's timers (`setInterval` polling) become plain server loops, and most of the API
   polling goes away.

That turns ~15 polling loops in a browser into one long-running process. It's a few days of work,
best done after this Docker setup has run a couple of streams.
