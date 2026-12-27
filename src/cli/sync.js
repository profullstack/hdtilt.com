// The CLI and TUI side of an hdtilt account: OAuth 2.1 sign-in (code + PKCE,
// loopback, from @profullstack/auth-system/cli) and syncing the saved
// playlists and favorites with the account's library.
//
// The CLI keys playlists by name, the web app by id, so the config remembers
// which id each local name came from (`libraryIds`).

import { createTokenStore, getAccessToken, login, logout } from '@profullstack/auth-system/cli';
import { readConfig, writeConfig } from '../core/config.js';
import { mergeIds } from '../core/library.js';

export const CLIENT_ID = 'hdtilt-cli';
export const issuer = () => (process.env.HDTILT_ISSUER || 'https://hdtilt.com').replace(/\/$/, '');
export const tokenStore = () =>
  createTokenStore('hdtilt', process.env.HDTILT_HOME ? { dir: process.env.HDTILT_HOME } : {});

export async function signIn({ manual } = {}) {
  const store = tokenStore();
  await login({ issuer: issuer(), clientId: CLIENT_ID, store, ...(manual ? { manual: true } : {}) });
  return whoami();
}

export async function signOut() {
  await logout({ store: tokenStore() }).catch(() => {});
}

async function api(path, init = {}) {
  const store = tokenStore();
  const token = await getAccessToken({ store }).catch(() => null);
  if (!token) throw new Error('not signed in; run `hdtilt login`');
  const res = await fetch(`${issuer()}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `${issuer()} answered ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const whoami = () => api('/api/me');

/** Are we signed in at all (without a network call)? */
export async function signedIn() {
  try {
    return Boolean(await tokenStore().load());
  } catch {
    return false;
  }
}

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'playlist';

function toLibrary(cfg, names = {}) {
  const ids = cfg.libraryIds || {};
  const playlists = [];
  const favorites = {};
  const recent = {};
  for (const [name, source] of Object.entries(cfg.playlists)) {
    if (source.type === 'text') continue;
    const id = ids[name] || `cli-${slug(name)}`;
    ids[name] = id;
    playlists.push({ id, name: names[id] || name, source });
    favorites[id] = cfg.favorites[name] || [];
  }
  cfg.libraryIds = ids;
  return { playlists, favorites, recent };
}

/**
 * Pull the account's library into the config, then push the result back.
 * `syncedFavorites` is what the account had last time, so a favorite removed on
 * one side is not brought back by the other. Returns what changed locally.
 */
export async function sync() {
  const remote = await api('/api/library');
  const cfg = await readConfig();
  cfg.libraryIds ||= {};
  let added = 0;
  const names = {}; // the account's own names: a rename there is not undone from here
  const nameFor = Object.fromEntries(Object.entries(cfg.libraryIds).map(([n, id]) => [id, n]));
  const deleted = new Set([...(remote.data?.deleted || []), ...(cfg.deletedIds || [])]);
  for (const p of remote.data?.playlists || []) {
    if (deleted.has(p.id)) continue;
    let name = nameFor[p.id] || p.name;
    if (!nameFor[p.id] && cfg.playlists[name] && JSON.stringify(cfg.playlists[name]) !== JSON.stringify(p.source)) {
      name = `${p.name} (${p.id.slice(-4)})`; // same name, different playlist: keep both
    }
    if (!cfg.playlists[name]) added++;
    cfg.playlists[name] = p.source;
    cfg.libraryIds[name] = p.id;
    names[p.id] = p.name;
    cfg.favorites[name] = mergeIds(
      cfg.favorites[name] || [],
      remote.data.favorites?.[p.id] || [],
      cfg.syncedFavorites?.[p.id],
    );
  }
  // Removed on another device: gone here too.
  for (const id of remote.data?.deleted || []) {
    const name = nameFor[id];
    if (!name || !cfg.playlists[name]) continue;
    delete cfg.playlists[name];
    delete cfg.favorites[name];
    delete cfg.libraryIds[name];
    if (cfg.current === name) delete cfg.current;
  }
  cfg.current ??= Object.keys(cfg.playlists)[0];
  const lib = toLibrary(cfg, names);
  await writeConfig(cfg);
  const put = async (baseVersion) =>
    api('/api/library', {
      method: 'PUT',
      body: JSON.stringify({
        data: { ...remote.data, ...lib, recent: remote.data?.recent || {}, deleted: [...deleted] },
        baseVersion,
      }),
    });
  try {
    await put(remote.version);
  } catch (e) {
    if (e.status !== 409) throw e;
    return sync(); // another device wrote between our read and write
  }
  await writeConfig({ ...(await readConfig()), syncedFavorites: lib.favorites });
  return { added, playlists: lib.playlists.length };
}

/** Fire-and-forget push after a local change, when signed in. */
export async function pushQuietly() {
  if (!(await signedIn())) return;
  try {
    await sync();
  } catch {}
}

/* ---- key vault: unlock or lock this account's library on the server ---- */

/**
 * `hdtilt vault unlock|lock|status`. The passphrase is read here and only the
 * derived data key goes to the server, which holds it in memory (8h default).
 */
export async function vault(action = 'status', { ttl = '8h', recovery = false, read } = {}) {
  const { bytesToBase64, createSealer, wipe } = await import('@profullstack/sealed-secrets');
  const sealer = createSealer({ app: 'hdtilt', scope: 'library' });
  const status = await api('/api/vault');
  if (action === 'status') return status;
  if (action === 'lock') return api('/api/vault/lock', { method: 'POST', body: '{}' });
  if (action !== 'unlock') throw new Error('usage: hdtilt vault [status|unlock|lock] [--ttl 8h] [--recovery]');
  if (!status.exists) throw new Error('No key vault yet: create one in Account on the website first');
  const secret = await read(recovery ? 'Recovery key: ' : 'Passphrase: ');
  const dek = recovery
    ? await sealer.unlockSealWithRecovery(status.seal, secret.trim(), status.userId)
    : await sealer.unlockSeal(status.seal, secret, status.userId);
  try {
    return await api('/api/vault/unlock', { method: 'POST', body: JSON.stringify({ dek: bytesToBase64(dek), ttl }) });
  } finally {
    wipe(dek);
  }
}
