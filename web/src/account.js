// The signed-in account: its session, the screens that make one, and keeping
// the library (playlists, favorites, recents) the same on every device.

import { bytesToBase64, createSealer, wipe } from '@profullstack/sealed-secrets';
import { mergeLibraries } from '../../src/core/library.js';
import * as store from './store.js';

export { mergeLibraries };

let session = store.prefs.read('session', null); // { accessToken, refreshToken, user }
const listeners = new Set();

export const current = () => session?.user || null;
export const onChange = (fn) => listeners.add(fn);
const emit = () => {
  for (const fn of listeners) fn(current());
};

function save(next) {
  session = next;
  store.prefs.write('session', next);
  emit();
}

/** Swap an expired access token for a new one; false when the session is over. */
async function refresh() {
  if (!session?.refreshToken) return false;
  const r = await fetch('/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: session.refreshToken }),
  });
  if (!r.ok) {
    // Only a refusal ends the session. A 5xx is the server restarting, and
    // signing a TV out over that would be worse than one failed request.
    if (r.status < 500) save(null);
    return false;
  }
  const { tokens } = await r.json();
  save({ ...session, ...tokens });
  return true;
}

/** fetch with the session attached, refreshed once if it has expired. */
export async function authedFetch(path, init = {}) {
  const go = () =>
    fetch(path, {
      ...init,
      headers: { ...(init.headers || {}), ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}) },
    });
  let res = await go();
  // Access tokens last an hour; the refresh token keeps a TV signed in.
  if (res.status === 401 && session && (await refresh())) res = await go();
  return res;
}

async function call(path, body, { auth = false, method = body === undefined ? 'GET' : 'POST' } = {}) {
  const init = {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const res = auth ? await authedFetch(path, init) : await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `server answered ${res.status}`);
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * The cookie the stream proxy wants: <video> and <img> requests cannot carry
 * the session's bearer token. Renewed at start and after every sign-in.
 */
export async function renewMediaCookie() {
  if (!session) return;
  await call('/api/auth/media', {}, { auth: true }).catch(() => {});
}

export async function signIn(login, password) {
  const r = await call('/api/auth/login', { login, password });
  store.prefs.write('hadAccount', true);
  save({ ...r.tokens, user: r.user });
  await renewMediaCookie();
  return r.user;
}
export const register = (username, email, password, profile = {}) =>
  call('/api/auth/register', { ...profile, username, email, password });
/** The shared profile (name, company, title, LinkedIn) for the signed-in account. */
export const getProfile = () => call('/api/v1/me/profile', undefined, { auth: true });
export const getOpenProfile = (url) =>
  call(`/api/v1/me/profile?openprofile=${encodeURIComponent(url)}`, undefined, { auth: true });
export const saveProfile = (fields) => call('/api/v1/me/profile', fields, { auth: true, method: 'PATCH' });
export const resend = (email) => call('/api/auth/resend', { email });
export const forgot = (email) => call('/api/auth/forgot', { email });
export const reset = (token, password) => call('/api/auth/reset', { token, password });
export async function verify(token) {
  const r = await call('/api/auth/verify', { token });
  store.prefs.write('hadAccount', true);
  save({ ...r.tokens, user: r.user });
  await renewMediaCookie();
  return r.user;
}
export async function signOut() {
  if (session)
    call('/api/auth/logout', { refreshToken: session.refreshToken, accessToken: session.accessToken }).catch(() => {});
  save(null);
}
/* ------------------------------------------------------------------ CoinPay */
// Sign in with CoinPay: the server does the OAuth; the callback leaves a
// single-use code that becomes this browser's session here.

/** Where "Sign in with CoinPay" goes; `next` is where to land afterwards. */
export const coinpayStartUrl = (next = '/home') => `/api/v1/coinpay/oauth/start?next=${encodeURIComponent(next)}`;

export async function finishCoinpay(code) {
  const r = await call('/api/auth/coinpay', { code });
  store.prefs.write('hadAccount', true);
  save({ ...r.tokens, user: r.user });
  await renewMediaCookie();
  return r;
}
export const coinpayStatus = () => call('/api/v1/coinpay/link', undefined, { auth: true });
/** Connect CoinPay to the signed-in account: off to CoinPay, back to /account. */
export async function connectCoinpay() {
  const { url } = await call('/api/v1/coinpay/link', {}, { auth: true });
  location.assign(url);
}
export const disconnectCoinpay = () => call('/api/v1/coinpay/link', undefined, { auth: true, method: 'DELETE' });

export const authorize = (query, decision) => call('/api/oauth/authorize', { query, decision }, { auth: true });
/** /link: look up (no decision) or approve/deny the code a TV is showing. */
export const linkDevice = (code, decision) => call('/api/oauth/device', { code, decision }, { auth: true });

/* --------------------------------------------------------------- library */
// The library is kept on the server; this device works on a copy. It is read
// at start, when the page comes back into view and every minute, and a change
// is written straight away. A change made while the server is out of reach is
// remembered (`dirty`) and written on the next contact.

let version = store.prefs.read('libraryVersion', 0);
let owner = store.prefs.read('libraryOwner', null); // whose copy this device holds
let dirty = store.prefs.read('libraryDirty', false);
let edits = 0; // counts changes, to see one made while a write was under way
let pushTimer = 0;
let gather = null; // () => Promise<library>
let apply = null; // (remote, base) => Promise<void>
let queue = Promise.resolve();

/** Why the last read or write did not work, or null. */
export let saveError = null;
const savers = new Set();
export const onSaved = (fn) => savers.add(fn);

/** One read or write at a time. */
function inTurn(fn) {
  const run = queue.then(async () => {
    try {
      await fn();
      saveError = null;
    } catch (e) {
      saveError = e;
      throw e;
    } finally {
      for (const f of savers) f(saveError);
    }
  });
  queue = run.catch(() => {});
  return run;
}

/**
 * Wire the library to the app: `collect` builds it from local state, `merge`
 * folds the server's copy (and the one before it) into local state.
 */
export function attachLibrary(collect, merge) {
  gather = collect;
  apply = merge;
}

const setDirty = (on) => {
  dirty = on;
  store.prefs.write('libraryDirty', on);
};

async function read(tries = 0) {
  const remote = await call('/api/library', undefined, { auth: true });
  const me = current()?.id ?? current()?.email ?? null;
  const base = await store.get('libraryBase', null);
  const news = remote.version !== version || owner !== me || !base;
  if (news && remote.data) await apply(remote.data, base);
  // A first contact joins two copies, so the result has to go back.
  const joined = news && (!base || owner !== me);
  version = remote.version;
  owner = me;
  store.prefs.write('libraryVersion', version);
  store.prefs.write('libraryOwner', owner);
  if (remote.data) await store.set('libraryBase', remote.data);
  if (dirty || joined || !remote.data) await write(tries);
}

async function write(tries = 0) {
  const at = edits;
  const data = await gather();
  try {
    const r = await call('/api/library', { data, baseVersion: version }, { auth: true, method: 'PUT' });
    version = r.version;
    store.prefs.write('libraryVersion', version);
    await store.set('libraryBase', data);
    if (edits === at) setDirty(false);
  } catch (e) {
    // Another device wrote first: take theirs, merge, try again.
    if (e.status !== 409 || tries >= 3) throw e;
    setDirty(true);
    await read(tries + 1);
  }
}

/** Bring this device up to date with the account. */
export async function refreshLibrary() {
  if (!session || !gather) return;
  return inTurn(() => read());
}

/** Write what changed here now; rejects when the server did not take it. */
export async function saveLibrary() {
  clearTimeout(pushTimer);
  if (!session || !gather) return;
  setDirty(true);
  edits++;
  return inTurn(() => write());
}

/** Call after any small change (a favorite, a channel watched); written in a moment. */
export function changed() {
  if (!session) return;
  setDirty(true);
  edits++;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => inTurn(() => write()).catch(() => {}), 800);
}

/** Put an M3U file in the account; resolves to the address it is read at from now on. */
export async function storeFile(text) {
  let body = new Blob([text]);
  // A long list packs down to a tenth, and the server takes 15 MB.
  if (typeof CompressionStream !== 'undefined')
    body = await new Response(body.stream().pipeThrough(new CompressionStream('gzip'))).blob();
  const res = await authedFetch('/api/files', { method: 'POST', body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(data.error || (res.status === 413 ? 'That file is too large' : `server answered ${res.status}`));
  return data.url;
}

/** Signing out: this device no longer holds anybody's copy. */
export async function forgetLibrary() {
  clearTimeout(pushTimer);
  await queue;
  version = 0;
  owner = null;
  setDirty(false);
  store.prefs.write('libraryVersion', 0);
  store.prefs.write('libraryOwner', null);
  await store.del('libraryBase');
}

/* ------------------------------------------------------------------ key vault */
// The library is sealed with a passphrase only the account holder knows. All
// the crypto happens here; the server gets the sealed record and, on unlock,
// only the derived data key (never the passphrase), held in its memory.

const sealer = createSealer({ app: 'hdtilt', scope: 'library' });
export const LOST_PASSPHRASE =
  'If you lose both your passphrase and your recovery key, the library stored on our server is gone for good: nobody here can open it. Your devices keep their own copies.';

export const vaultStatus = () => call('/api/vault', undefined, { auth: true });

async function sendUnlock(dek, ttl) {
  try {
    return await call('/api/vault/unlock', { dek: bytesToBase64(dek), ttl }, { auth: true });
  } finally {
    wipe(dek);
  }
}

/** First time: returns the recovery key, to show once. */
export async function createVault(passphrase, ttl = '8h') {
  const { userId } = await vaultStatus();
  const made = await sealer.createSeal(passphrase, userId);
  try {
    await call('/api/vault', { seal: made.seal }, { auth: true });
  } catch (e) {
    wipe(made.dek);
    throw e;
  }
  await sendUnlock(made.dek, ttl);
  return made.recoveryKey;
}

export async function unlockVault(secret, { recovery = false, ttl = '8h' } = {}) {
  const { userId, seal } = await vaultStatus();
  const dek = recovery
    ? await sealer.unlockSealWithRecovery(seal, secret.trim(), userId)
    : await sealer.unlockSeal(seal, secret, userId);
  return sendUnlock(dek, ttl);
}

export const lockVault = () => call('/api/vault/lock', {}, { auth: true });
