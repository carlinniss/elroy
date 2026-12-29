import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DELETE, GET, POST } from '@/app/api/control/session/route';
import { isPanelAuthorized } from '@/lib/panel-auth';
import { isControlAuthorized } from '@/lib/control-auth';
import { redisCommand } from '@/lib/redis-rest';

vi.mock('@/lib/redis-rest', () => ({ redisCommand: vi.fn() }));
const url = 'https://panel.test';
const secret = 'test-only';
const ticket = 'a'.repeat(64);
const key = 'elroy:panel:ticket:' + createHash('sha256').update(ticket).digest('hex');
const cache = new Map<string, string>();
function request(method = 'GET', cookie = '', headers: Record<string,string> = {}) {
  return new Request(url + '/api/control/session', { method,
    headers: { 'x-elroy-panel':'1', 'sec-fetch-site':'same-origin', origin:url, cookie, ...headers },
    body: method === 'POST' ? JSON.stringify({ticket}) : undefined });
}

beforeEach(() => {
  vi.stubEnv('ELROY_PUBLIC_URL',url);
  vi.stubEnv('ELROY_CONTROL_SECRET',secret);
  cache.clear();
  vi.mocked(redisCommand).mockImplementation(async args => {
    const k = String(args[1]);
    const prev = cache.get(k);
    if (args[0] === 'SET') {
      cache.set(k, String(args[2]));
      expect(args.slice(3)).toEqual(['EX',90*86400]);
      return 'OK';
    }
    if (args[0] === 'DEL' || args[0] === 'GETDEL') cache.delete(k);
    return prev ?? null;
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

describe('desktop panel access', () => {
  it('redeems once, remembers a browser, and revokes the session on sign out', async () => {
    cache.set(key, '1');
    const res = await POST(request('POST'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ok:true});
    const value = res.headers.get('set-cookie')!;
    expect(value).toContain('HttpOnly; Secure; SameSite=Strict');
    expect(value).not.toContain(ticket);
    expect(value).not.toContain(secret);
    const cookie = value.split(';')[0];
    expect((await POST(request('POST'))).status).toBe(401);
    expect((await GET(request('GET', cookie))).ok).toBe(true);
    expect(await isPanelAuthorized(request('GET',cookie))).toBe(true);
    expect(isControlAuthorized(request('GET',cookie))).toBe(false);
    expect((await DELETE(request('DELETE',cookie))).headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await isPanelAuthorized(request('GET',cookie))).toBe(false);
  });
  it('rejects missing or expired tickets and cross-origin attempts before redemption', async () => {
    expect((await POST(request('POST'))).status).toBe(401);
    cache.set(key, '1');
    for (const h of [{'sec-fetch-site':'same-site'}, {origin:'https://other.test'}, {'x-elroy-panel':''}]) {
      expect((await POST(request('POST','',h))).status).toBe(401);
      expect(cache.has(key)).toBe(true);
    }
    vi.stubEnv('ELROY_CONTROL_SECRET','');
    expect((await POST(request('POST'))).status).toBe(401);
  });
  it('keeps the existing overlay working and limits cookie access to the panel', async () => {
    const auth = {Authorization:'Bearer '+secret};
    expect(await isPanelAuthorized(request('GET','',auth))).toBe(true);
    const res = await POST(request('POST','',auth));
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    expect(await isPanelAuthorized(request('GET',cookie,{'x-elroy-panel':''}))).toBe(false);
    expect(await isPanelAuthorized(request('GET',cookie,{origin:'https://other.test'}))).toBe(false);
    vi.stubEnv('ELROY_CONTROL_SECRET','rotated-test');
    expect(await isPanelAuthorized(request('GET',cookie))).toBe(false);
  });
});
