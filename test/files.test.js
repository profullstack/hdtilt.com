import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { MemoryAdapter } from '@profullstack/auth-system';
import { createAccounts, memoryStore } from '../src/server/accounts.js';
import { createFiles } from '../src/server/files.js';
import { startServer } from '../src/server/server.js';

const site = 'https://hdtilt.test';
const M3U = '#EXTM3U\n#EXTINF:-1 tvg-id="a" group-title="News",News é\nhttp://tv.example/user/secret/1.ts\n';
const mail = [];
let srv;
let base;
let token;
const call = (path, init = {}, auth = token) =>
  fetch(base + path, { ...init, headers: { ...init.headers, ...(auth ? { authorization: `Bearer ${auth}` } : {}) } });
const json = (body, method = 'POST') => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

beforeAll(async () => {
  const accounts = createAccounts({
    adapter: new MemoryAdapter(),
    sendEmail: async (m) => mail.push(m),
    env: { SITE_URL: site, HDTILT_JWT_SECRET: 'test-secret-test-secret-test-secret' },
  });
  // allowPrivate off: reading our own file must not depend on reaching the site.
  srv = await startServer({ port: 0, public: true, accounts, authPerMinute: 1000, remux: false });
  base = `http://127.0.0.1:${srv.address().port}`;
  const who = { username: 'filer', email: 'f@example.org', password: 'couch-potato', first_name: 'F', last_name: 'L' };
  await call('/api/auth/register', json(who));
  const link = new URL(mail[0].text.match(/https?:\/\/\S+\/verify\?token=\S+/)[0]);
  await call('/api/auth/verify', json({ token: link.searchParams.get('token') }));
  const r = await (await call('/api/auth/login', json({ login: 'filer', password: 'couch-potato' }))).json();
  token = r.tokens.accessToken;
});
afterAll(() => srv.close());

describe('playlist files in an account', () => {
  it('needs an account', async () => {
    expect((await call('/api/files', { method: 'POST', body: M3U }, null)).status).toBe(401);
  });
  it('keeps a file, plain or gzipped, and reads it back at its address', async () => {
    for (const body of [M3U, gzipSync(M3U)]) {
      const r = await call('/api/files', { method: 'POST', body });
      expect(r.status).toBe(201);
      const { url } = await r.json();
      expect(url).toMatch(/^https:\/\/hdtilt\.test\/f\/[\w-]{43}\.m3u$/);
      const got = await call(new URL(url).pathname, {}, null);
      expect(got.status).toBe(200);
      expect(got.headers.get('content-type')).toContain('mpegurl');
      expect(await got.text()).toBe(M3U);
      // Everything that loads a playlist takes it as an ordinary M3U.
      const loaded = await (await call('/api/load', json({ source: { type: 'm3u', url } }))).json();
      expect(loaded.channels.map((c) => c.name)).toEqual(['News é']);
    }
  });
  it('refuses what is not a playlist, and unknown addresses', async () => {
    expect((await call('/api/files', { method: 'POST', body: 'hello' })).status).toBe(400);
    expect((await call(`/f/${'A'.repeat(43)}.m3u`, {}, null)).status).toBe(404);
  });
});

describe('what the store holds', () => {
  it('is not readable without the address, and is limited', async () => {
    const store = memoryStore({});
    const seen = [];
    const files = createFiles({ store: { ...store, putFile: (...a) => (seen.push(a), store.putFile(...a)) }, site });
    const { url } = await files.add('u', Buffer.from(M3U));
    const [id, , blob] = seen[0];
    expect(url).not.toContain(id);
    expect(blob.includes('secret')).toBe(false);
    for (let i = 1; i < 20; i++) await files.add('u', Buffer.from(M3U));
    await expect(files.add('u', Buffer.from(M3U))).rejects.toMatchObject({ status: 413 });
    await files.add('someone-else', Buffer.from(M3U));
  });
  it('lets go of a file a week after its playlist went, not before', async () => {
    const store = memoryStore({});
    const files = createFiles({ store, site });
    const { url } = await files.add('u', Buffer.from(M3U));
    const named = { playlists: [{ source: { type: 'm3u', url } }] };
    const read = () => files.read(files.tokenIn(url));
    await files.sweep('u', { playlists: [] });
    expect(await read()).not.toBeNull();
    await files.sweep('u', named); // back again: the clock stops
    const real = Date.now;
    try {
      Date.now = () => real() + 8 * 86400_000;
      await files.sweep('u', named);
      expect(await read()).not.toBeNull();
      await files.sweep('u', { playlists: [] });
      Date.now = () => real() + 16 * 86400_000;
      await files.sweep('u', { playlists: [] });
      expect(await read()).toBeNull();
    } finally {
      Date.now = real;
    }
  });
});
