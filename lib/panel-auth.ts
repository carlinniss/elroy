import { createHash, createHmac, randomBytes } from 'node:crypto';
import { getControlSecret, isControlAuthorized } from './control-auth';
import { redisCommand } from './redis-rest';

const cookieName = '__Host-elroy-panel';
const lifetime = 90 * 86400;
const opaque = /^[a-f0-9]{64}$/;

// Only same-origin JS calls from the control panel opt into cookie authentication.
// Existing OBS, listener and source bearer tokens remain independent.
export function panelRequest(req: Request) {
  if (req.headers.get('x-elroy-panel') !== '1') return false;
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = req.headers.get('origin');
  const publicUrl = process.env.ELROY_PUBLIC_URL?.trim() || req.url;
  return !origin || origin === new URL(publicUrl).origin;
}

function sessionKey(value: string) {
  return 'elroy:panel:session:' + createHmac('sha256', getControlSecret()).update(value).digest('hex');
}

function currentKey(req: Request) {
  const entry = req.headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='));
  const value = entry?.slice(cookieName.length + 1);
  return value && opaque.test(value) ? sessionKey(value) : undefined;
}

export async function hasPanelSession(req: Request) {
  if (!getControlSecret() || !panelRequest(req)) return false;
  const key = currentKey(req);
  return !!key && await redisCommand(['GET', key]) === '1';
}

export async function isPanelAuthorized(req: Request) {
  return isControlAuthorized(req) || await hasPanelSession(req);
}

function cookie(value: string) {
  return cookieName + '=' + value + '; Max-Age=' + (value ? lifetime : 0) + '; Path=/; HttpOnly; Secure; SameSite=Strict';
}

export async function signInPanel(req: Request) {
  if (!getControlSecret() || !panelRequest(req)) return;
  if (!isControlAuthorized(req)) {
    const ticket = (await req.json().catch(() => null))?.ticket;
    if (typeof ticket !== 'string' || !opaque.test(ticket)) return;
    const hash = createHash('sha256').update(ticket).digest('hex');
    if (await redisCommand(['GETDEL', 'elroy:panel:ticket:' + hash]) !== '1') return;
  }
  const value = randomBytes(32).toString('hex');
  if (await redisCommand(['SET', sessionKey(value), '1', 'EX', lifetime]) !== 'OK') return;
  const previous = currentKey(req);
  if (previous) await redisCommand(['DEL', previous]);
  return cookie(value);
}

export async function signOutPanel(req: Request) {
  if (!panelRequest(req)) return;
  const key = currentKey(req);
  if (key) await redisCommand(['DEL', key]);
  return cookie('');
}
