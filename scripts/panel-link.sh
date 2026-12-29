#!/bin/sh
# Run by the local desktop launcher over SSH. Its stdout is a one-use ticket.
set -eu
cd "$(dirname "$0")/.."
docker compose exec -T app node - <<'NODE'
const { randomBytes, createHash } = require('node:crypto');
(async () => {
  const ticket = randomBytes(32).toString('hex');
  const hash = createHash('sha256').update(ticket).digest('hex');
  const res = await fetch(process.env.KV_REST_API_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.KV_REST_API_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(['SET', 'elroy:panel:ticket:' + hash, '1', 'EX', 60, 'NX']),
  });
  if (!res.ok || (await res.json()).result !== 'OK') process.exit(1);
  process.stdout.write(ticket);
})().catch(() => process.exit(1));
NODE
