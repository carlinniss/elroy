#!/usr/bin/env node
// Advance the Spotify queue and record song history even when OBS is closed.
const elroyUrl = (process.env.ELROY_URL || 'http://app:3000').trim().replace(/\/$/, '');
const secret = process.env.ELROY_CONTROL_SECRET?.trim();
const headers = secret ? { Authorization: 'Bearer ' + secret } : {};
const tickMs = 5_000;

setInterval(() => {
  fetch(elroyUrl + '/api/spotify/requests', { headers, signal: AbortSignal.timeout(8_000) })
    .catch(() => { /* App restarting. Retry on the next tick. */ });
}, tickMs);
