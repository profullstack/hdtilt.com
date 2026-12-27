// hdtilt web: a TV screen. The picture is always there; everything else is an
// overlay that a remote, a keyboard, a mouse or a finger can drive.

import { attachSource, isTvBrowser } from '@profullstack/player';
import { renderProfileFields } from '@profullstack/profile';
import { indexAt, nowNext, progress } from '../../src/core/epg.js';
import { filterByWords } from '../../src/core/match.js';
import { catchupUrl, groupsOf } from '../../src/core/sources.js';
import { b64urlEncode, proxyPath } from '../../src/core/util.js';
import * as account from './account.js';
import * as api from './data.js';
import * as store from './store.js';
import { createSubs } from './subs.js';
import * as vod from './vod.js';

const { V } = vod;

const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const isTv = isTvBrowser(navigator.userAgent);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// On a TV the picture belongs on the whole screen, and reaching a small ⛶
// button with a remote is a chore. Browsers only allow fullscreen from a
// touch or key press, so the first one does it, and so does picking a
// channel or film. Leaving fullscreen is honoured until the next pick. On by
// default on a TV browser; ?fullscreen=on|off overrides that, and is remembered.
{
  const asked = new URLSearchParams(location.search).get('fullscreen');
  if (asked === 'on' || asked === 'off') store.prefs.write('fullscreen', asked);
}
const fsAuto = store.prefs.read('fullscreen', isTv ? 'on' : 'off') === 'on';
let fsDeclined = false;
function autoFullscreen(e) {
  if (!fsAuto || fsDeclined || document.fullscreenElement || !document.fullscreenEnabled) return;
  // Not while typing, nor on the account screens: the jump to fullscreen can
  // close a TV's on-screen keyboard mid-password, and there is no picture yet.
  if (e?.target?.closest?.('input, textarea, select')) return;
  if (S.mode === 'sheet' && $('sheet').dataset.screen === 'account') return;
  if (navigator.userActivation && !navigator.userActivation.isActive) return;
  document.documentElement.requestFullscreen?.().catch(() => {});
}

const FAV = '★ Favorites';
const RECENT = '↺ Recent';
const ALL = 'All channels';
const CH_TTL = 12 * 3600_000;
const EVERY = 'all';

const S = {
  playlists: [], // [{ id, name, source }]
  pl: null, // the playlist Movies & Shows browses, and the first one loaded
  sets: new Map(), // playlist id -> { data, live }, for every playlist loaded
  trouble: new Map(), // playlist id -> why it did not load
  scope: EVERY, // the playlist Live TV, Favorites, Recent and the guide show, or EVERY
  live: [], // channels in scope
  byId: new Map(), // every loaded channel, in scope or not
  groups: [],
  favs: new Set(),
  pins: [], // favorites moved to the top, first one on top
  recent: [],
  group: ALL,
  view: [], // channels in the open group
  focus: 0, // index in view
  groupFocus: 0,
  pane: 'channels', // or 'groups'
  mode: 'tv', // tv | list | guide | vod | sheet
  playing: null,
  previous: null,
  query: '',
  epg: new Map(), // channel id -> programmes
  epgAsked: new Set(),
  attached: null,
  catchup: null, // { programme } when playing an archive
  vod: null, // { item, show, offset, remux, duration } when playing a film or an episode
};

/* ------------------------------------------------------------ subtitles */

const subs = createSubs({
  video: $('video'),
  panel: $('subs'),
  now: () => S.vod && { item: S.vod.item, show: S.vod.show, offset: S.vod.offset },
  onToggle: (open) => {
    document.body.classList.toggle('subs-open', open);
    if (!open) {
      holdChrome();
      if (!$('banner').hidden) updateControls();
    }
  },
  toast: (t) => toast(t),
});

/* ---------------------------------------------------------------- boot */

async function boot() {
  if ('serviceWorker' in navigator && location.protocol === 'https:')
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  tick();
  setInterval(tick, 15_000);
  await api.health();
  S.playlists = await store.get('playlists', []);
  // A desktop or self-hosted install can see what `hdtilt add` saved.
  const saved = await api.savedPlaylists();
  for (const s of saved) {
    if (!S.playlists.some((p) => p.source.type === 'saved' && p.source.name === s.name)) {
      S.playlists.push({ id: `saved:${s.name}`, name: s.name, source: { type: 'saved', name: s.name } });
    }
  }
  // Signed in from before: make sure the stream proxy's cookie is fresh.
  if (account.current() && api.serverInfo.public) await account.renewMediaCookie();
  account.attachLibrary(collectLibrary, mergeLibrary);
  account.onSaved(paintSaved);
  account.onChange(updateNavAccount);
  updateNavAccount();
  if (signInFirst()) {
    // Email links and the CLI's sign-in pages still work signed out.
    if (await handleRoute()) return;
    return go(signInPath(), { replace: true });
  }
  // The account's copy is the real one: read it before choosing what to open.
  // Not for long, though, when this device already knows some playlists.
  if (account.current()) {
    const read = account.refreshLibrary().catch(() => {});
    await (S.playlists.length ? Promise.race([read, sleep(2500)]) : read);
  }
  S.scope = store.prefs.read('scope', EVERY);
  if (!S.playlists.some((p) => p.id === S.scope)) S.scope = EVERY;
  // A deep link to a channel plays that one rather than the last one watched.
  const linked = /^\/watch\/([^/]+)/.exec(location.pathname)?.[1];
  const channelId = linked ? decodeURIComponent(linked) : null;
  let pl = S.playlists.find((p) => channelId?.startsWith(keyOf(p.id, ''))) || firstPlaylist();
  // One this device has loaded before opens at once; a dead one must not hold it up.
  if (pl && !(await store.get(`ch:${pl.id}`))) {
    for (const p of S.playlists)
      if (await store.get(`ch:${p.id}`)) {
        pl = p;
        break;
      }
  }
  // A playlist this device has never loaded can take a while (and a busy server
  // can drop it): the home screen shows that happening instead of a blank picture.
  if (pl && !(await store.get(`ch:${pl.id}`)) && !/^\/(account|settings|verify|reset|oauth)/.test(location.pathname)) {
    loadInBackground(pl);
    return go('/home', { replace: true });
  }
  if (pl) await usePlaylist(pl, { channelId });
  if (await handleRoute()) return;
  if (!pl && !/^\/(account|settings)/.test(location.pathname)) return go('/settings/add', { replace: true });
  render(location.pathname + location.search);
}

/* ------------------------------------------------------------- playlists */
// Every playlist is loaded, one after another, and the picker (S.scope) says
// which of them the lists show. Two providers can use the same channel id, so
// in here a channel's id is `<playlist>!<its id>`; `rawId` is the provider's.
// What is stored, and what the server is told, uses the provider's.

const keyOf = (plId, id) => `${plId}!${id}`;
const inScope = (key) => S.scope === EVERY || String(key).startsWith(keyOf(S.scope, ''));
const dataOf = (ch) => S.sets.get(ch?.pl)?.data || null;
const plName = (id) => S.playlists.find((p) => p.id === id)?.name || '';
const favCount = () => [...S.favs].filter(inScope).length;
/** The provider in small text; with a single playlist it would say nothing. */
const provTag = (plId) => (S.playlists.length > 1 && plId ? `<span class="prov">${esc(plName(plId))}</span>` : '');

/** The playlist to open first: the picked one, else the one last watched. */
function firstPlaylist() {
  const want = S.scope !== EVERY ? S.scope : store.prefs.read('current', null);
  return S.playlists.find((p) => p.id === want) || S.playlists[0] || null;
}

/** Load one playlist, from this device if it was loaded lately. Throws what went wrong. */
async function ensureSet(pl) {
  if (S.sets.has(pl.id)) return;
  const cached = await store.get(`ch:${pl.id}`);
  if (!cached) return void (await loadFresh(pl));
  setData(pl, cached.data);
  if (Date.now() - cached.at > CH_TTL) loadFresh(pl).catch(() => {});
}

let loadingOthers = null;
/** The rest of the playlists, behind whatever is on screen. One failing does not stop the next. */
function loadOthers() {
  loadingOthers ??= (async () => {
    for (let pl; (pl = S.playlists.find((p) => !S.sets.has(p.id) && !S.trouble.has(p.id))); ) {
      try {
        await ensureSet(pl);
      } catch (e) {
        S.trouble.set(pl.id, e.message || String(e));
      }
      listsChanged();
    }
  })().finally(() => {
    loadingOthers = null;
  });
  return loadingOthers;
}

/** Try a playlist that failed again. */
async function retryPlaylist(plId) {
  S.trouble.delete(plId);
  listsChanged();
  await loadOthers();
}

/**
 * Load `pl` first and start its last channel, then the other playlists.
 * `background`: the home screen is showing how the load goes, so nothing plays,
 * nothing navigates, and a failure is thrown to the caller.
 */
async function usePlaylist(pl, { channelId = null, background = false } = {}) {
  S.pl = pl;
  store.prefs.write('current', pl.id);
  if (!background) stageMsg(`Loading ${esc(pl.name)}…`);
  await loadMarks();
  try {
    await ensureSet(pl);
    S.trouble.delete(pl.id);
  } catch (e) {
    if (e.status === 401) {
      S.pl = null;
      if (background) throw e;
      return go(signInPath(), { replace: true });
    }
    S.trouble.set(pl.id, e.message || String(e));
    // Another playlist may well work: one dead provider is not a dead app.
    const next = S.playlists.find((p) => !S.trouble.has(p.id));
    if (next) {
      toast(`Could not load ${pl.name}. Opening ${next.name}.`);
      if (S.scope === pl.id) setScope(EVERY);
      return usePlaylist(next, { channelId, background });
    }
    if (background) {
      if (!S.sets.size) S.pl = null;
      // Trying again starts with a clean slate.
      S.trouble.clear();
      throw e;
    }
    stageMsg(`<strong>Could not load ${esc(pl.name)}</strong>${esc(e.message)}`);
    return openSettings();
  }
  await vod.loadHistory(pl.id);
  buildGroups();
  loadOthers();
  if (background) return;
  const last = lastChannel(channelId);
  if (last) play(last);
  else stageMsg('<strong>No live channels in this playlist</strong>');
}

function lastChannel(channelId = null) {
  if (!S.pl) return null;
  const at = (id) => id && (S.byId.get(id) || S.byId.get(keyOf(S.pl.id, id)));
  return (
    at(channelId) || at(store.prefs.read(`last:${S.pl.id}`, null)) || S.sets.get(S.pl.id)?.live[0] || S.live[0] || null
  );
}

/** Favorites, pins and recents of every playlist, from this device's copy. */
async function loadMarks() {
  const at = markEdits;
  const all = { fav: [], pin: [], recent: [] };
  for (const p of S.playlists)
    for (const k of Object.keys(all))
      all[k].push(...(await store.get(`${k}:${p.id}`, [])).map((id) => keyOf(p.id, id)));
  // Each playlist keeps its own recents; this device remembers how they interleave.
  const known = new Set(all.recent);
  const order = (await store.get('recentOrder', [])).filter((k) => known.has(k));
  if (at !== markEdits) return loadMarks(); // a star was pressed meanwhile
  S.favs = new Set(all.fav);
  S.pins = all.pin;
  S.recent = [...new Set([...order, ...all.recent])];
}

let markEdits = 0; // counts them, so a slow read never undoes a newer one
/** Write one playlist's favorites (fav), pins (pin) or recents (recent) back to the device. */
function saveMarks(kind, plId) {
  const from = { fav: S.favs, pin: S.pins, recent: S.recent }[kind];
  const pre = keyOf(plId, '');
  markEdits++;
  return store.set(
    `${kind}:${plId}`,
    [...from].filter((k) => k.startsWith(pre)).map((k) => k.slice(pre.length)),
  );
}

function setScope(id) {
  S.scope = id;
  store.prefs.write('scope', id);
}

/** Favorites, groups and rows follow the picker, whichever screen it is on. */
async function pickPlaylist(id) {
  const pl = S.playlists.find((p) => p.id === id);
  if (S.mode === 'vod') {
    if (!pl) return;
    // Movies & Shows browses one catalogue at a time; "All" elsewhere stays "All".
    if (S.scope !== EVERY) setScope(id);
    S.pl = pl;
    store.prefs.write('current', id);
    buildGroups();
    return go(`/vod/${V.kind === 'series' ? 'shows' : 'movies'}`, { replace: true });
  }
  setScope(pl ? id : EVERY);
  if (pl) {
    S.pl = pl;
    store.prefs.write('current', id);
  }
  buildGroups();
  if (S.mode === 'list') {
    renderHead();
    history.replaceState(history.state, '', listPath());
  }
  if (S.mode === 'guide') {
    G.list = guideChannels();
    G.row = Math.max(0, G.list.indexOf(S.playing));
    G.top = 0;
    syncGuideFav();
    renderGuide();
  }
  if (pl && S.trouble.has(id)) retryPlaylist(id);
}

/** The picker: one button per playlist, "All" first where a list can mix them. */
function pickerHtml() {
  if (S.playlists.length < 2) return '';
  const cur = S.mode === 'vod' ? S.pl?.id : S.scope;
  const chip = (id, name, title = '') =>
    `<button type="button" class="chip${id === cur ? ' cur' : ''}${S.trouble.has(id) ? ' bad' : ''}" data-pl="${esc(id)}" aria-pressed="${id === cur}"${title ? ` title="${esc(title)}"` : ''}>${esc(name)}${S.trouble.has(id) ? ' ⚠' : !S.sets.has(id) && id !== EVERY ? ' …' : ''}</button>`;
  return `<div class="pl-pick" role="group" aria-label="Playlist">${S.mode === 'vod' ? '' : chip(EVERY, 'All')}${S.playlists
    .map((p) => chip(p.id, p.name, S.trouble.get(p.id)))
    .join('')}</div>`;
}

/** Where the picker sits on the open screen. */
const pickSlot = () => $({ list: 'list-pick', vod: 'vod-pick', guide: 'guide-pick' }[S.mode] || '');
const pickHeld = () => Boolean(pickSlot()?.contains(document.activeElement));

/** Redraw the picker in place; the remote stays on the button it was on. */
function paintPicker() {
  const box = pickSlot();
  if (!box) return;
  const held = pickHeld();
  box.innerHTML = pickerHtml();
  if (held) box.querySelector('.cur')?.focus();
}

document.addEventListener('click', (e) => {
  const b = e.target.closest?.('.pl-pick [data-pl]');
  if (!b) return;
  e.stopPropagation();
  const byKey = e.detail === 0; // Enter on a remote or keyboard, not a pointer
  pickPlaylist(b.dataset.pl);
  if (byKey) setTimeout(() => pickSlot()?.querySelector('.cur')?.focus(), 0);
});

/** Arrow keys on the picker: along it, up to the nav, down to the filter. */
function pickerKey(e) {
  const btns = [...e.target.closest('.pl-pick').querySelectorAll('button')];
  const i = btns.indexOf(e.target);
  const k = e.key;
  if (k === 'Enter' || k === ' ') return;
  if (k === 'ArrowRight') btns[Math.min(btns.length - 1, i + 1)].focus();
  else if (k === 'ArrowLeft') btns[Math.max(0, i - 1)].focus();
  else if (k === 'ArrowUp') {
    e.target.blur();
    focusNav();
  } else if (k === 'ArrowDown') ({ list: $('q'), vod: $('vq'), guide: $('gfav') })[S.mode]?.focus();
  else if (k === 'Escape' || k === 'GoBack' || k === 'BrowserBack' || BACK_CODES.has(e.keyCode)) e.target.blur();
  else return;
  e.preventDefault();
}

/** Up from a filter box: the picker when there is one, else the nav. */
function aboveFilter() {
  const slot = pickSlot();
  const b = slot?.querySelector('.cur') || slot?.querySelector('button');
  if (b) b.focus();
  else focusNav();
}

/** A playlist arrived, failed or went: redraw, with the selection and scroll where they were. */
function listsChanged() {
  if (!S.pl) return;
  const box = $('channels');
  const held = S.view[S.focus]?.id;
  const was = S.focus;
  buildGroups({ redraw: false });
  if (S.mode === 'list') {
    const i = S.view.findIndex((c) => c.id === held);
    if (i >= 0) S.focus = i;
    renderGroups();
    updateCount();
    paintPicker();
    renderChannels();
    if (i >= 0 && i !== was) {
      box.scrollTop += (i - was) * rowPx();
      renderChannels();
    }
  } else if (S.mode === 'guide') {
    const row = G.list[G.row]?.id;
    G.list = guideChannels();
    G.row = Math.max(
      0,
      G.list.findIndex((c) => c.id === row),
    );
    syncGuideFav();
    renderGuide();
  } else if (S.mode === 'vod') paintPicker();
  else if (onSettings()) openSettings({ keep: true });
  else refreshHome();
}

/**
 * fn(), again after a pause when the server was only busy. 503/504 are nginx
 * while the server restarts, and a dropped connection has no status. The app's
 * own refusals (a bad provider login, a dead playlist URL) are 4xx or 502.
 */
async function retrying(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const transient = !e.status || e.status === 503 || e.status === 504;
      if (!transient || i >= 5) throw e;
      HOME.retry = i + 1;
      refreshHome();
      await sleep(Math.min(2000 * 2 ** i, 15_000));
    }
  }
}

async function loadFresh(pl) {
  const data = await retrying(() => api.load(pl.source));
  const keep = {
    channels: data.channels,
    epgUrl: data.epgUrl,
    source: data.source || pl.source,
    account: data.account || null,
  };
  await store.set(`ch:${pl.id}`, { at: Date.now(), data: keep });
  S.trouble.delete(pl.id);
  setData(pl, keep);
  if (S.playlists.includes(pl)) listsChanged();
  return keep;
}

function setData(pl, data) {
  const live = data.channels.filter((c) => c.kind === 'live');
  const mine = (live.length ? live : data.channels).map((c) => ({
    ...c,
    id: keyOf(pl.id, c.id),
    rawId: c.id,
    pl: pl.id,
  }));
  // The full list stays on disk: an M3U can carry 300,000 films.
  const { channels, ...rest } = data;
  S.sets.set(pl.id, { data: rest, live: mine, films: channels.some((c) => c.kind !== 'live') });
  forgetGuide(pl.id);
  if (V.plId === pl.id) V.plId = null;
}

/** Programmes are asked for again after a playlist changed. */
function forgetGuide(plId) {
  const pre = keyOf(plId, '');
  for (const k of [...S.epg.keys()]) if (k.startsWith(pre)) S.epg.delete(k);
  for (const k of [...S.epgAsked]) if (k.startsWith(pre)) S.epgAsked.delete(k);
}

function buildGroups({ redraw = true } = {}) {
  const loaded = S.playlists.filter((p) => S.sets.has(p.id));
  S.byId = new Map(loaded.flatMap((p) => S.sets.get(p.id).live.map((c) => [c.id, c])));
  S.live = loaded.filter((p) => S.scope === EVERY || p.id === S.scope).flatMap((p) => S.sets.get(p.id).live);
  if (S.playing && S.playing.kind === 'live') S.playing = S.byId.get(S.playing.id) || S.playing;
  const names = groupsOf(S.live).map((g) => ({ name: g.name, count: g.count }));
  S.groups = [
    { name: FAV, count: favCount() },
    { name: RECENT, count: S.recent.filter(inScope).length },
    { name: ALL, count: S.live.length },
    ...names,
  ];
  if (!S.groups.some((g) => g.name === S.group)) S.group = ALL;
  setView();
  // The list may have been opened while channels were still loading.
  if (redraw && S.mode === 'list') {
    renderGroups();
    renderHead();
    renderChannels(true);
  }
}

/** Favorites: the ones moved to the top first (newest move on top), the rest in playlist order. */
function favList() {
  const favs = S.live.filter((c) => S.favs.has(c.id));
  if (!S.pins.length) return favs;
  const top = new Set(S.pins);
  const pinned = S.pins.map((id) => S.byId.get(id)).filter((c) => c && inScope(c.id) && S.favs.has(c.id));
  return [...pinned, ...favs.filter((c) => !top.has(c.id))];
}

/** The channels of the current group, before any filter. */
function groupList() {
  if (S.group === FAV) return favList();
  if (S.group === RECENT)
    return S.recent
      .filter(inScope)
      .map((id) => S.byId.get(id))
      .filter(Boolean);
  if (S.group === ALL) return S.live;
  return S.live.filter((c) => c.group === S.group);
}

/** Every word in the name or group, any order (core/match.js), or the channel number. */
function filterChannels(list, query) {
  return filterByWords(list, query);
}

function setView() {
  const list = filterChannels(groupList(), S.query);
  S.view = list;
  S.focus = Math.max(
    0,
    list.findIndex((c) => c.id === S.playing?.id),
  );
}

/* -------------------------------------------------------------- playback */

async function play(ch, { viaProxy = false, url = null, programme = null } = {}) {
  if (!ch) return;
  if (ch.kind && ch.kind !== 'live') return playVod({ ...ch, id: ch.rawId ?? ch.id });
  fsDeclined = false;
  autoFullscreen();
  if (S.vod) {
    saveVodPos();
    S.vod = null;
    subs.detach();
  }
  if (S.playing && S.playing.id !== ch.id && S.playing.kind !== 'vod') S.previous = S.playing;
  S.playing = ch;
  S.catchup = programme ? { programme } : null;
  store.prefs.write(`last:${ch.pl}`, ch.rawId);
  store.prefs.write('current', ch.pl);
  if (S.mode === 'tv' && /^\/(watch\/|$)/.test(location.pathname)) history.replaceState(history.state, '', watchPath());
  S.recent = [ch.id, ...S.recent.filter((id) => id !== ch.id)].slice(0, 40 * Math.max(1, S.playlists.length));
  store.set('recentOrder', S.recent);
  saveMarks('recent', ch.pl);
  account.changed();
  showBanner();
  stageMsg('');
  S.attached?.destroy();
  S.attached = null;
  const video = $('video');
  video.removeAttribute('src');
  const target = api.playable(iosUrl(url || ch.url, ch), { viaProxy });
  const mine = {};
  S.current = mine;
  let failed = false;
  const onError = (msg) => {
    if (S.current !== mine || failed) return;
    failed = true;
    // Direct playback fails on CORS long before it fails on anything else.
    if (!target.proxied && !viaProxy) return play(ch, { viaProxy: true, url, programme });
    stageMsg(`<strong>Can't play ${esc(ch.name)}</strong>${esc(msg)}`);
  };
  try {
    const att = await attachSource(video, {
      src: target.src,
      kind: target.kind,
      live: !programme,
      isTv,
      onError,
      onNotice: (m) => S.current === mine && m && stageMsg(esc(m)),
      unplayableAdvice: 'Try it in VLC or mpv: copy the stream URL from Settings.',
    });
    if (S.current !== mine) return att.destroy();
    S.attached = att;
    // A direct stream that never starts is almost always CORS refusing it
    // quietly (mpegts.js reports that as "reconnecting", not as an error).
    if (!target.proxied) {
      setTimeout(() => {
        if (S.current === mine && !failed && video.readyState < 2) onError('no picture yet');
      }, 9000);
    }
    video.play().catch((err) => {
      // A newer channel replacing this one rejects its play() too (AbortError);
      // only NotAllowedError is the browser refusing sound.
      if (err?.name !== 'NotAllowedError' || S.current !== mine) return;
      // The browser refuses sound until the viewer has touched the page. Play
      // the picture now and turn the sound on at their first tap or key.
      autoMuted = true;
      video.muted = true;
      video.play().catch(() => {});
      stageMsg('Tap anywhere or press a key for sound');
    });
  } catch (e) {
    onError(e.message || String(e));
  }
  if (S.mode === 'list') renderChannels();
}

/* ---------------------------------------------------------- films, episodes */

// Codecs every browser decodes. Anything else (AC-3, E-AC-3, DTS, MKV at all)
// goes through the server's ffmpeg, which copies the picture and makes the
// sound AAC (src/server/remux.js).
const PLAIN_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const PLAIN_VIDEO = new Set(['h264', 'vp9', 'av1', 'vp8']);

/**
 * Play a film or an episode. `start`: seconds (default: where it was left).
 * `remuxed`: go through ffmpeg even if the file looks playable as it is.
 * `show`: the series an episode belongs to (for next-episode and the history).
 */
async function playVod(item, { start = null, remuxed = false, show = undefined } = {}) {
  if (!item) return;
  if (S.vod && S.vod.item.id !== item.id) saveVodPos();
  // A seek restarts the same title: leaving fullscreen is still honoured then.
  if (S.vod?.item.id !== item.id) fsDeclined = false;
  autoFullscreen();
  if (S.playing && S.playing.kind === 'live') S.previous = S.playing;
  const plId = S.vod?.item.id === item.id ? S.vod.plId : S.pl?.id;
  show = show === undefined ? (S.vod?.item.id === item.id ? S.vod.show : vodShowFor(item)) : show;
  S.playing = item;
  S.catchup = null;
  const at = Math.max(0, Math.floor(start ?? vod.resumeAt(item.id)));
  if (S.mode === 'tv' && /^\/(watch\/|$)/.test(location.pathname)) history.replaceState(history.state, '', watchPath());
  S.attached?.destroy();
  S.attached = null;
  const video = $('video');
  video.removeAttribute('src');
  const mine = {};
  S.current = mine;
  const canConvert = Boolean(api.serverInfo.hls);
  let remux = canConvert && remuxed;
  // An .mp4 with ordinary codecs plays as it is, and seeks natively. Ask first.
  let info = null;
  if (canConvert && !remux) {
    const plainFile = /\.(mp4|m4v|webm|mov)(\?|$)/i.test(item.url);
    if (!plainFile) remux = true;
    else {
      stageMsg(`Opening ${esc(item.name)}…`);
      info = await api.vodInfo(item.url).catch(() => null);
      if (S.current !== mine) return;
      if (info && ((info.audio && !PLAIN_AUDIO.has(info.audio)) || (info.video && !PLAIN_VIDEO.has(info.video))))
        remux = true;
    }
  }
  S.vod = {
    item,
    show,
    plId,
    offset: remux ? at : 0,
    remux,
    duration: info?.duration || item.duration || item.dur || null,
  };
  showBanner();
  stageMsg(`Opening ${esc(item.name)}…`);
  if (remux && !S.vod.duration) {
    api
      .vodInfo(item.url)
      .then((i) => {
        if (S.current === mine && i?.duration) {
          S.vod.duration = i.duration;
          updateControls();
        }
      })
      .catch(() => {});
  }
  // An episode opened from Continue watching knows its show by name only;
  // fetch the episodes so the next one can follow.
  if (show && !show.episodes && S.pl) {
    api
      .vod(S.pl.source, { seriesId: show.seriesId })
      .then((r) => S.current === mine && r.show && (S.vod.show = r.show))
      .catch(() => {});
  }
  const target = remux
    ? { src: `/hls/${b64urlEncode(item.url)}/index.m3u8?vod=1&t=${at}`, kind: 'hls', proxied: true }
    : api.playable(item.url, { kind: 'vod' });
  let failed = false;
  const onError = (msg) => {
    if (S.current !== mine || failed) return;
    failed = true;
    if (!remux && canConvert) return playVod(item, { start: Math.floor(video.currentTime || at), remuxed: true, show });
    if (!remux && !target.proxied) {
      const via = { src: proxyPath(item.url, 'mp4'), kind: 'mp4' };
      return attachVod(video, via, mine, at, false, () =>
        stageMsg(`<strong>Can't play ${esc(item.name)}</strong>${esc(msg)}`),
      );
    }
    stageMsg(`<strong>Can't play ${esc(item.name)}</strong>${esc(msg)}`);
  };
  await attachVod(video, target, mine, remux ? 0 : at, true, onError);
  if (S.mode === 'vod') renderVodItems();
}

async function attachVod(video, target, mine, seekTo, watchStall, onError) {
  try {
    const att = await attachSource(video, {
      src: target.src,
      kind: target.kind,
      live: false,
      isTv,
      onError,
      onNotice: (m) => S.current === mine && m && stageMsg(esc(m)),
      unplayableAdvice: 'Try it in VLC or mpv: copy the stream URL from Settings.',
    });
    if (S.current !== mine) return att.destroy();
    S.attached = att;
    if (att.unplayable) return onError(att.unplayable);
    // The subtitle picked for this title, shifted to where this session starts.
    subs.attach();
    if (seekTo)
      video.addEventListener('loadedmetadata', () => S.current === mine && (video.currentTime = seekTo), {
        once: true,
      });
    // A file the browser cannot decode often just sits there instead of failing.
    if (watchStall) setTimeout(() => S.current === mine && video.readyState < 2 && onError('no picture yet'), 25_000);
    video.play().catch((err) => {
      // Seeking replaces the source, which rejects this play() (AbortError): not a refusal.
      if (err?.name !== 'NotAllowedError' || S.current !== mine) return;
      autoMuted = true;
      video.muted = true;
      video.play().catch(() => {});
      stageMsg('Tap anywhere or press a key for sound');
    });
  } catch (e) {
    onError(e.message || String(e));
  }
}

/** The show an episode belongs to, when the screen behind it has it open. */
function vodShowFor(item) {
  if (V.show?.episodes?.some((e) => e.id === item.id)) return V.show;
  return item.show || null;
}

/** Where the film is, in its own time (an ffmpeg session starts at `offset`). */
function vodTime() {
  const v = $('video');
  return (S.vod?.offset || 0) + (v.currentTime || 0);
}
function vodDuration() {
  const v = $('video');
  if (S.vod?.duration) return S.vod.duration;
  return Number.isFinite(v.duration) && v.duration > 0 ? (S.vod?.offset || 0) + v.duration : null;
}

let lastSaved = 0;
function saveVodPos() {
  if (!S.vod?.plId) return;
  const t = vodTime();
  if (!t) return;
  lastSaved = Date.now();
  vod.remember(S.vod.plId, S.vod.item, t, vodDuration(), S.vod.show);
}

/** Jump to `t` seconds. Inside what ffmpeg has made: a seek; past it: a new start. */
function vodSeek(t) {
  if (!S.vod) return;
  const v = $('video');
  const dur = vodDuration();
  t = Math.max(0, dur ? Math.min(t, dur - 1) : t);
  if (!S.vod.remux) {
    v.currentTime = t;
    return;
  }
  const rel = t - S.vod.offset;
  const end = v.seekable.length ? v.seekable.end(v.seekable.length - 1) : 0;
  if (rel >= 0 && rel <= end) v.currentTime = rel;
  else playVod(S.vod.item, { start: Math.floor(t), remuxed: true, show: S.vod.show });
}

$('video').addEventListener('timeupdate', () => {
  if (S.vod && Date.now() - lastSaved > 10_000) saveVodPos();
});
$('video').addEventListener('pause', () => S.vod && saveVodPos());
addEventListener('pagehide', () => S.vod && saveVodPos());
$('video').addEventListener('ended', () => {
  if (!S.vod) return;
  const dur = vodDuration();
  if (dur && vodTime() < dur - 30) return; // an ffmpeg session ending early is not the end
  vod.remember(S.vod.plId, S.vod.item, dur || vodTime(), dur, S.vod.show);
  const next = vod.nextEpisode(S.vod.show, S.vod.item);
  if (next) {
    toast(`Next: ${vod.epLabel(next)} ${next.name}`);
    playVod(next, { start: 0, show: S.vod.show });
  } else stageMsg(`<strong>${esc(S.vod.item.name)}</strong>The end.`);
});

/**
 * An Xtream line that also serves HLS gives Safari on iPhone the .m3u8 of the
 * same channel, so nothing has to be converted on the server.
 */
function iosUrl(url, ch) {
  const formats = dataOf(ch)?.account?.formats || [];
  if (api.canMse() || !formats.includes('m3u8')) return url;
  return url.replace(/(\/live\/[^/]+\/[^/]+\/\d+)\.ts(\?|$)/, '$1.m3u8$2');
}

function zap(step) {
  const list = S.view.length && S.view.includes(S.playing) ? S.view : S.live;
  const i = list.indexOf(S.playing);
  // Playing something the picker has filtered out: start at the near end.
  play(i < 0 ? list[step > 0 ? 0 : list.length - 1] : list[(i + step + list.length) % list.length]);
}

function stageMsg(html) {
  const m = $('stage-msg');
  m.innerHTML = html;
  m.hidden = !html;
}

// Playing clears an error or a "loading", but not the "tap for sound" hint.
$('video').addEventListener('playing', () => !autoMuted && stageMsg(''));

/* ------------------------------------------------------------------ guide data */

const GUIDE_BACK = 6 * 3600_000;
const GUIDE_AHEAD = 18 * 3600_000;

async function ensureEpg(channels) {
  const want = channels.filter((c) => dataOf(c)?.epgUrl && !S.epgAsked.has(c.id)).slice(0, 400);
  if (!want.length) return;
  // Each playlist has its own guide, and one that is down leaves the others be.
  const byPl = groupByPl(want);
  await Promise.all(
    [...byPl].map(async ([plId, list]) => {
      for (const c of list) S.epgAsked.add(c.id);
      try {
        const now = Date.now();
        const ask = list.map((c) => ({ ...c, id: c.rawId }));
        const got = await api.guide(dataOf(list[0]).epgUrl, ask, now - GUIDE_BACK, now + GUIDE_AHEAD);
        for (const [id, progs] of Object.entries(got)) S.epg.set(keyOf(plId, id), progs);
        if (S.mode === 'list') renderChannels();
        if (S.mode === 'guide') renderGuide();
        if (!$('banner').hidden) showBanner(false);
      } catch {
        for (const c of list) S.epgAsked.delete(c.id);
      }
    }),
  );
}

function groupByPl(list) {
  const m = new Map();
  for (const c of list) m.set(c.pl, [...(m.get(c.pl) || []), c]);
  return m;
}

// Programmes roll over; ask again every half hour.
setInterval(() => S.epgAsked.clear(), 30 * 60_000);

const nn = (ch) => nowNext(S.epg.get(ch.id), Date.now());

/* --------------------------------------------------------------- banner */

let bannerTimer = 0;
let autoMuted = false; // muted by the browser's autoplay rule, not by the viewer
function showBanner(autohide = true) {
  const ch = S.playing;
  if (!ch) return;
  if (S.vod) return showVodBanner(autohide);
  ensureEpg([ch]);
  const b = $('banner');
  const { now, next } = S.catchup ? { now: S.catchup.programme, next: null } : nn(ch);
  $('banner-info').innerHTML = `
    ${logo(ch, 'logo')}
    <div>
      <div><span class="no">${ch.chno ?? ''}</span> <span class="name">${esc(ch.name)}</span> ${provTag(ch.pl)}</div>
      ${now ? `<div class="now">${esc(now.title)} <span class="times">${hhmm(now.start)} – ${hhmm(now.stop)}</span></div>` : `<div class="now times">${dataOf(ch)?.epgUrl ? 'No programme information' : esc(ch.group)}</div>`}
      ${now && !S.catchup ? `<div class="bar"><i style="width:${(progress(now) * 100).toFixed(1)}%"></i></div>` : ''}
      ${next ? `<div class="next">Next: ${hhmm(next.start)} ${esc(next.title)}</div>` : ''}
    </div>
    <div class="tags">${S.catchup ? '<span class="tag">CATCH-UP</span>' : '<span class="tag live">LIVE</span>'}<button type="button" class="fav-btn banner-fav${S.favs.has(ch.id) ? ' on' : ''}" aria-pressed="${S.favs.has(ch.id)}">${S.favs.has(ch.id) ? '★ Favorite' : '☆ Favorite'}</button></div>`;
  b.hidden = false;
  updateControls();
  document.body.classList.add('chrome-on');
  clearTimeout(bannerTimer);
  if (autohide) bannerTimer = setTimeout(hideChrome, 5000);
}

/** A film's or an episode's banner: what it is, and the seek bar below. */
function showVodBanner(autohide) {
  const { item, show } = S.vod;
  const ep = item.season != null;
  const title = ep && show?.name ? show.name : item.name;
  const sub = ep ? `${vod.epLabel(item)} · ${item.name}` : [item.year, item.group].filter(Boolean).join(' · ');
  const next = vod.nextEpisode(S.vod.show, item);
  $('banner-info').innerHTML = `
    ${logo({ name: title, logo: item.logo || show?.logo }, 'logo poster')}
    <div>
      <div><span class="name">${esc(title)}</span></div>
      <div class="now">${esc(sub)} ${provTag(S.vod.plId)}</div>
      ${next ? `<div class="next">Next: ${vod.epLabel(next)} ${esc(next.name)}</div>` : ''}
    </div>
    <div class="tags"><span class="tag">${ep ? 'EPISODE' : 'MOVIE'}</span>${next ? '<button type="button" class="fav-btn banner-fav vod-next">Next episode ▸</button>' : ''}</div>`;
  $('banner').hidden = false;
  updateControls();
  document.body.classList.add('chrome-on');
  clearTimeout(bannerTimer);
  if (autohide) bannerTimer = setTimeout(hideChrome, 5000);
}

$('banner').addEventListener('click', (e) => {
  if (e.target.closest('.vod-next') && S.vod) {
    e.stopPropagation();
    return playVod(vod.nextEpisode(S.vod.show, S.vod.item), { start: 0, show: S.vod.show });
  }
  if (!e.target.closest('.fav-btn')) return;
  e.stopPropagation();
  toggleFav(S.playing);
  showBanner();
});

/* ------------------------------------------------------------- controls */

const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>',
  muted:
    '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.6 3 2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4z"/></svg>',
  cc: '<svg viewBox="0 0 24 24"><path d="M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1z"/></svg>',
  pip: '<svg viewBox="0 0 24 24"><path d="M19 7h-8v6h8V7zm2-4H3a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h18a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm0 16H3V5h18v14z"/></svg>',
  fs: '<svg viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
  unfs: '<svg viewBox="0 0 24 24"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>',
};
const clock = (t) => {
  if (!Number.isFinite(t)) return '0:00';
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(Math.floor(t % 60)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const ctl = (name) => $('controls').querySelector(`[data-c="${name}"]`);

function updateControls() {
  const v = $('video');
  const play = ctl('play');
  play.innerHTML = v.paused ? ICON.play : ICON.pause;
  play.setAttribute('aria-label', v.paused ? 'Play' : 'Pause');
  const silent = v.muted || v.volume === 0;
  ctl('mute').innerHTML = silent ? ICON.muted : ICON.vol;
  ctl('mute').setAttribute('aria-label', silent ? 'Unmute' : 'Mute');
  $('vol').value = String(silent ? 0 : v.volume);
  ctl('cc').innerHTML = ICON.cc;
  ctl('cc').hidden = !(S.vod && api.serverInfo.subtitles);
  ctl('cc').classList.toggle('on', subs.on);
  ctl('cc').setAttribute('aria-pressed', String(subs.on));
  ctl('pip').innerHTML = ICON.pip;
  ctl('pip').hidden = !document.pictureInPictureEnabled;
  ctl('fs').innerHTML = document.fullscreenElement ? ICON.unfs : ICON.fs;
  ctl('fs').hidden = !document.fullscreenEnabled;
  // A film has its own clock: an ffmpeg session starts where it was asked to.
  if (S.vod) {
    const dur = vodDuration();
    $('seekwrap').hidden = !dur;
    if (dur && !seeking) {
      $('seek').max = String(dur);
      $('seek').value = String(vodTime());
      $('t-cur').textContent = clock(vodTime());
      $('t-dur').textContent = clock(dur);
    }
    return;
  }
  // A catch-up programme has an end, so it can be scrubbed; live TV cannot.
  const seekable = Boolean(S.catchup) && Number.isFinite(v.duration) && v.duration > 0;
  $('seekwrap').hidden = !seekable;
  if (seekable && !seeking) {
    $('seek').max = String(v.duration);
    $('seek').value = String(v.currentTime);
    $('t-cur').textContent = clock(v.currentTime);
    $('t-dur').textContent = clock(v.duration);
  }
}

function togglePlay() {
  const v = $('video');
  if (v.paused) v.play().catch(() => {});
  else v.pause();
}

function setVolume(x) {
  const v = $('video');
  v.volume = Math.min(1, Math.max(0, x));
  v.muted = v.volume === 0;
}

/** Keep the controls up while someone is using them. */
function holdChrome() {
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(hideChrome, 5000);
}

let seeking = false;
$('controls').addEventListener('click', (e) => {
  e.stopPropagation();
  const b = e.target.closest('[data-c]');
  holdChrome();
  if (!b) return;
  const v = $('video');
  const c = b.dataset.c;
  if (c === 'play') togglePlay();
  if (c === 'mute') {
    autoMuted = false;
    if (v.muted || v.volume === 0) {
      v.muted = false;
      if (v.volume === 0) v.volume = 0.5;
    } else v.muted = true;
  }
  if (c === 'fs') toggleFullscreen();
  if (c === 'cc') subs.toggle();
  if (c === 'pip') {
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    else v.requestPictureInPicture?.().catch(() => {});
  }
});
$('vol').addEventListener('input', (e) => {
  holdChrome();
  setVolume(Number(e.target.value));
});
$('seek').addEventListener('input', (e) => {
  seeking = true;
  holdChrome();
  $('t-cur').textContent = clock(Number(e.target.value));
});
$('seek').addEventListener('change', (e) => {
  if (S.vod) vodSeek(Number(e.target.value));
  else $('video').currentTime = Number(e.target.value);
  seeking = false;
});
for (const ev of ['play', 'pause', 'volumechange', 'durationchange', 'timeupdate'])
  $('video').addEventListener(ev, () => !$('banner').hidden && updateControls());
document.addEventListener('fullscreenchange', () => !$('banner').hidden && updateControls());

// The volume is yours, across channels and visits. A mute the browser forced
// on us is not yours, so it is never saved (it used to be, and every later
// visit started muted). Old saves (no v: 2) carried that, so their mute is ignored.
$('video').addEventListener('volumechange', () => {
  if (autoMuted) return;
  const v = $('video');
  store.prefs.write('volume', { v: 2, level: v.volume, muted: v.muted });
});
{
  const saved = store.prefs.read('volume', null);
  if (saved) {
    $('video').volume = Math.min(1, Math.max(0, Number(saved.level) || 1));
    $('video').muted = saved.v === 2 && Boolean(saved.muted);
  }
}

/** The first touch or key press is what browsers wait for before allowing sound. */
function soundOn(e) {
  if (!autoMuted) return;
  // M and the mute button unmute by themselves; doing it here too would let
  // them toggle straight back to muted.
  if (e.key === 'm' || e.key === 'AudioVolumeMute' || e.target?.closest?.('[data-c="mute"]')) return;
  autoMuted = false;
  const v = $('video');
  v.muted = false;
  if (v.paused) v.play().catch(() => {});
  if (/for sound/.test($('stage-msg').textContent)) stageMsg('');
}
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, soundOn, true);

addEventListener('keydown', (e) => e.key !== 'Escape' && autoFullscreen(e), true);
addEventListener('pointerdown', autoFullscreen, true);
// Back or Esc on a remote leaves fullscreen without asking us: that counts as a no.
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) fsDeclined = true;
});

function hideChrome() {
  // The subtitles panel sits on the banner: it stays up until it is closed.
  if (subs.isOpen()) return;
  $('banner').hidden = true;
  navPinned = false;
  if (S.mode === 'tv') navFocus = -1;
  syncNav();
  document.body.classList.remove('chrome-on');
}

function logo(ch, cls) {
  // "Channel 10" -> C10, "BBC One HD" -> BO: a number is worth more than a letter.
  const words = ch.name
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .split(/\s+/)
    .filter(Boolean);
  const initials = esc(
    words
      .slice(0, 2)
      .map((w) => (/^\d+$/.test(w) ? w.slice(0, 3) : w[0]))
      .join('')
      .toUpperCase(),
  );
  if (!ch.logo) return `<span class="${cls}"><b>${initials}</b></span>`;
  const src = location.protocol === 'https:' && ch.logo.startsWith('http:') ? proxyPath(ch.logo) : ch.logo;
  return `<span class="${cls}"><img loading="lazy" alt="" src="${esc(src)}" onerror="this.replaceWith(Object.assign(document.createElement('b'),{textContent:'${initials}'}))"></span>`;
}

/* ----------------------------------------------------------- channel list */

const rowPx = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row')) || 64;

function openList({ groups = false, search = false } = {}) {
  closeAll();
  hideChrome();
  S.mode = 'list';
  syncNav();
  $('list').hidden = false;
  S.pane = groups ? 'groups' : 'channels';
  $('list').classList.toggle('groups-open', groups);
  S.groupFocus = Math.max(
    0,
    S.groups.findIndex((g) => g.name === S.group),
  );
  setView();
  renderGroups();
  renderHead(search);
  renderChannels(true);
}

function renderGroups() {
  const nav = $('groups');
  nav.innerHTML = '';
  S.groups.forEach((g, i) => {
    const b = el(
      'button',
      `${g.name === S.group ? 'cur' : ''} ${S.pane === 'groups' && i === S.groupFocus ? 'focus' : ''}`,
      `<span>${esc(g.name)}</span><span class="n">${g.count}</span>`,
    );
    b.onclick = () => pickGroup(i);
    nav.append(b);
  });
  railPager(nav);
  nav.querySelector('.focus')?.scrollIntoView({ block: 'nearest' });
}

function pickGroup(i) {
  S.group = S.groups[i].name;
  history.replaceState(history.state, '', listPath());
  S.groupFocus = i;
  S.query = '';
  setView();
  S.focus = Math.max(0, S.view.indexOf(S.playing));
  S.pane = 'channels';
  $('list').classList.remove('groups-open');
  renderGroups();
  renderHead();
  renderChannels(true);
}

function renderHead(focusFilter = false) {
  const h = $('list-head');
  const held = pickHeld();
  h.innerHTML = `<div id="list-pick" class="pick-slot">${pickerHtml()}</div><button type="button" class="close-btn" id="list-close" aria-label="Close, back to the picture">✕</button><h2>${esc(S.group)}</h2>
    <input id="q" class="filter" type="search" placeholder="Filter by name or number" value="${esc(S.query)}" autocomplete="off" spellcheck="false" aria-label="Filter channels">
    <span class="hint" id="list-count"></span>`;
  updateCount();
  $('list-close').onclick = () => closeToPicture();
  if (held) pickSlot().querySelector('.cur')?.focus();
  const q = $('q');
  q.oninput = () => {
    S.query = q.value.trim();
    history.replaceState(history.state, '', listPath());
    setView();
    S.focus = 0;
    updateCount();
    renderChannels(true);
  };
  if (focusFilter) q.focus();
}

function updateCount() {
  const c = $('list-count');
  if (c)
    c.textContent =
      S.group === FAV
        ? `${S.view.length} · ☆ or F removes after 10 seconds, again keeps · T moves to the top · ◀ groups`
        : `${S.view.length} · ☆ or F favorites · ◀ groups`;
}

/** Why a picked playlist has nothing to show: still loading, or it did not load. */
function waitingMsg() {
  const picked = S.scope === EVERY ? null : S.scope;
  if (picked && S.trouble.has(picked))
    return `<strong>${esc(plName(picked))} did not load.</strong> ${esc(S.trouble.get(picked))} <button type="button" class="btn" data-retry="${esc(picked)}">Try again</button>`;
  const wait = S.playlists.filter((p) => (!picked || p.id === picked) && !S.sets.has(p.id) && !S.trouble.has(p.id));
  if (!wait.length || S.query || G.q) return '';
  return `<span class="spin" aria-hidden="true"></span>Loading ${esc(wait.map((p) => p.name).join(', '))}…`;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-retry]');
  if (b) retryPlaylist(b.dataset.retry);
});

function renderChannels(scrollToFocus = false) {
  const box = $('channels');
  const rp = rowPx();
  if (!S.view.length) {
    const wait = waitingMsg();
    if (wait) {
      box.innerHTML = `<div class="empty">${wait}</div>`;
      return;
    }
    box.innerHTML = `<div class="empty">${S.group === FAV && !S.query ? 'No favorites yet. Tap ☆ on any channel, or press F while it is selected or playing.' : S.query ? `No channel here matches "${esc(S.query)}".` : 'Nothing here.'}</div>`;
    return;
  }
  let spacer = box.querySelector('.spacer');
  if (!spacer) {
    box.innerHTML = '';
    spacer = el('div', 'spacer');
    box.append(spacer);
  }
  spacer.style.height = `${S.view.length * rp + 8}px`;
  if (scrollToFocus) {
    const top = S.focus * rp;
    if (top < box.scrollTop || top + rp > box.scrollTop + box.clientHeight)
      box.scrollTop = top - box.clientHeight / 2 + rp / 2;
  }
  const first = Math.max(0, Math.floor(box.scrollTop / rp) - 4);
  const last = Math.min(S.view.length, Math.ceil((box.scrollTop + box.clientHeight) / rp) + 4);
  const rows = [];
  const visible = [];
  for (let i = first; i < last; i++) {
    const c = S.view[i];
    visible.push(c);
    const { now } = nn(c);
    const out = leaving.get(c.id);
    const fav = S.favs.has(c.id) && !out;
    const pinned = S.pins.includes(c.id);
    const cls = `row${i === S.focus && S.pane === 'channels' ? ' focus' : ''}${c.id === S.playing?.id ? ' playing' : ''}${out ? ' leaving' : ''}`;
    // A row is rebuilt on every scroll: a negative delay resumes its fade where it was.
    const fade = out ? `;animation-delay:-${Date.now() - out.at}ms` : '';
    rows.push(`<div class="${cls}" data-i="${i}" style="top:${i * rp + 4}px${fade}" role="option">
      <span class="no">${c.chno ?? i + 1}</span>${logo(c, 'logo')}
      <span class="meta"><div class="nm">${esc(c.name)}</div>
      <div class="pg">${provTag(c.pl)}${now ? `${esc(now.title)}` : dataOf(c)?.epgUrl ? '&nbsp;' : esc(c.group)}</div>
      ${now ? `<div class="bar"><i style="width:${(progress(now) * 100).toFixed(1)}%"></i></div>` : ''}</span>
      <span class="acts">${
        S.group === FAV && !out
          ? `<button type="button" class="pin-btn${pinned ? ' on' : ''}" data-pin="${i}" tabindex="-1" aria-pressed="${pinned}" aria-label="${pinned ? 'Back to its usual place' : 'Move to the top of favorites'}" title="${pinned ? 'Back to its usual place' : 'Move to the top'}">${PIN_ICON}</button>`
          : ''
      }<button type="button" class="fav-btn${fav ? ' on' : ''}" data-fav="${i}" tabindex="-1" aria-pressed="${fav}" aria-label="${out ? 'Keep in' : fav ? 'Remove from' : 'Add to'} favorites"${out ? ' title="Keep in favorites"' : ''}>${fav ? '★' : '☆'}</button></span></div>`);
  }
  for (const r of box.querySelectorAll('.row')) r.remove();
  spacer.insertAdjacentHTML('afterend', rows.join(''));
  ensureEpg(visible);
}

$('channels').addEventListener('scroll', () => S.mode === 'list' && renderChannels());
$('channels').addEventListener('click', (e) => {
  const star = e.target.closest('.fav-btn');
  if (star) {
    e.stopPropagation();
    return toggleFav(S.view[Number(star.dataset.fav)]);
  }
  const pin = e.target.closest('.pin-btn');
  if (pin) {
    e.stopPropagation();
    return togglePin(S.view[Number(pin.dataset.pin)]);
  }
  const r = e.target.closest('.row');
  if (!r) return;
  // The finger lifting after a long-press (which favorited) is not a pick.
  if (longPressed) {
    longPressed = false;
    return;
  }
  const i = Number(r.dataset.i);
  S.focus = i;
  S.pane = 'channels';
  const ch = S.view[i];
  // A click or tap means "watch this": play it and close the list. The remote
  // keeps TiviMate's preview, where OK plays and the list stays (keydown).
  if (ch.id !== S.playing?.id || S.catchup) play(ch);
  closeToPicture();
});
let longPressed = false;
let pressTimer = 0;
$('channels').addEventListener('pointerdown', (e) => {
  const r = e.target.closest('.row');
  if (!r || e.target.closest('.acts')) return;
  longPressed = false;
  pressTimer = setTimeout(() => {
    longPressed = true;
    toggleFav(S.view[Number(r.dataset.i)]);
  }, 650);
});
for (const ev of ['pointerup', 'pointerleave', 'pointercancel', 'scroll'])
  $('channels').addEventListener(ev, () => clearTimeout(pressTimer), true);

function moveFocus(step) {
  if (S.pane === 'groups') {
    S.groupFocus = Math.min(S.groups.length - 1, Math.max(0, S.groupFocus + step));
    return renderGroups();
  }
  if (!S.view.length) return;
  S.focus = (S.focus + step + S.view.length) % S.view.length;
  renderChannels(true);
}

const LEAVE_MS = 10000;
const PIN_ICON =
  '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h14M12 20V9M6 14l6-6 6 6"/></svg>';
/**
 * Favorites on their way out: id -> { ch, at, timer }. Where a list shows
 * favorites only, un-starring one would make its row vanish under the finger,
 * so it fades for ten seconds first and the same star (or F) keeps it. It is
 * still a favorite, here and in the synced library, until the timer fires.
 */
const leaving = new Map();

/** A list of favorites only: the Favorites group, or the guide switched to favorites. */
const favsOnly = () => (S.mode === 'list' && S.group === FAV) || (S.mode === 'guide' && G.favs);

async function toggleFav(ch) {
  if (!ch?.pl) return; // a film is not a channel
  const out = leaving.get(ch.id);
  if (out) {
    clearTimeout(out.timer);
    leaving.delete(ch.id);
    toast(`★ ${ch.name} stays in favorites`);
    return paintFavs();
  }
  if (S.favs.has(ch.id) && favsOnly()) {
    const id = ch.id;
    leaving.set(id, { ch, at: Date.now(), timer: setTimeout(() => dropFav(id), LEAVE_MS) });
    toast(`${ch.name} leaves favorites in 10 seconds. ☆ or F again keeps it.`);
    return paintFavs();
  }
  await setFav(ch, !S.favs.has(ch.id));
}

/** The ten seconds are up: it goes for real. */
async function dropFav(id) {
  const out = leaving.get(id);
  if (!out) return;
  clearTimeout(out.timer);
  leaving.delete(id);
  if (S.playlists.some((p) => p.id === out.ch.pl)) await setFav(out.ch, false, true);
}

async function setFav(ch, on, quiet = false) {
  on ? S.favs.add(ch.id) : S.favs.delete(ch.id);
  await saveMarks('fav', ch.pl);
  if (!on && S.pins.includes(ch.id)) {
    S.pins = S.pins.filter((id) => id !== ch.id);
    await saveMarks('pin', ch.pl);
  }
  account.changed();
  if (S.groups[0]) S.groups[0].count = favCount();
  if (S.mode === 'guide' && !quiet) toast(on ? `★ ${ch.name} added to favorites` : `${ch.name} removed from favorites`);
  paintFavs();
}

/** Redraw whatever is showing favorites, keeping the selection where it was. */
function paintFavs() {
  if (S.mode === 'list') {
    if (S.group === FAV) {
      // setView() jumps to the playing channel; a row leaving on its timer
      // must not move a selection that is somewhere else by now.
      const at = S.focus;
      const held = S.view[at]?.id;
      setView();
      const i = S.view.findIndex((c) => c.id === held);
      S.focus = i >= 0 ? i : Math.max(0, Math.min(at, S.view.length - 1));
    }
    renderGroups();
    updateCount();
    renderChannels();
  } else if (S.mode === 'guide') {
    if (G.favs) {
      const held = G.list[G.row]?.id;
      G.list = guideChannels();
      const i = G.list.findIndex((c) => c.id === held);
      G.row = i >= 0 ? i : Math.min(G.row, Math.max(0, G.list.length - 1));
    }
    renderGuide();
    syncGuideFav();
  } else showBanner();
}

/** Move a favorite to the top of the list, or put it back where the playlist has it. */
async function togglePin(ch) {
  if (!ch || !S.favs.has(ch.id) || leaving.has(ch.id)) return;
  const was = S.pins.includes(ch.id);
  S.pins = S.pins.filter((id) => id !== ch.id);
  if (!was) S.pins.unshift(ch.id);
  await saveMarks('pin', ch.pl);
  account.changed();
  toast(was ? `${ch.name} is back in its usual place` : `${ch.name} moved to the top of favorites`);
  if (S.mode === 'list' && S.group === FAV) {
    // The selection stays on the row position, ready for the next one to move.
    const at = S.focus;
    setView();
    S.focus = Math.max(0, Math.min(at, S.view.length - 1));
    renderChannels();
  }
}

/* ---------------------------------------------------------- Movies & Shows */

const vodAsk = (ask) => api.vod(S.pl.source, ask);
const vodKindSeg = () => (V.kind === 'series' ? 'shows' : 'movies');
/** The category list of the open kind (never a show). */
const vodListPath = () =>
  `/vod/${vodKindSeg()}/${encodeURIComponent(V.cat)}${V.q ? `?q=${encodeURIComponent(V.q)}` : ''}`;
/** The rail, remote-order: the two kinds, then the categories. */
const vodRailEntries = () => [{ kind: 'movie' }, { kind: 'series' }, ...vod.railOf()];

/**
 * /vod/movies[/<cat>][?q=]  /vod/shows[/<cat>]  /vod/show/<seriesId>
 * Categories are asked for once per kind, a category once until another opens.
 */
async function openVod({ seg, arg, q = '' } = {}) {
  closeAll();
  hideChrome();
  S.mode = 'vod';
  syncNav();
  $('vod').hidden = false;
  const seq = ++V.seq;
  if (V.plId !== S.pl.id) {
    const pl = S.pl;
    Object.assign(V, { plId: pl.id, catsKind: null, cats: [], items: [], show: null, cat: null, itemsKey: '' });
    V.loading = `Loading ${pl.name}…`;
    renderVod();
    await vod.loadHistory(pl.id);
    let films = null;
    try {
      await ensureSet(pl);
      // An M3U carries its films in the list; an Xtream line is asked (core/vod.js).
      if (S.sets.get(pl.id)?.films) films = (await store.get(`ch:${pl.id}`))?.data.channels || null;
    } catch (e) {
      S.trouble.set(pl.id, e.message || String(e));
    }
    if (seq !== V.seq || S.mode !== 'vod') {
      if (V.plId === pl.id) V.plId = null;
      return;
    }
    vod.setLocal(films);
    V.plId = pl.id;
    V.loading = '';
  }
  const seriesId = seg === 'show' ? Number(arg) : null;
  V.kind = seriesId || seg === 'shows' ? 'series' : 'movie';
  V.q = q;
  V.error = '';
  if (!seriesId) V.show = null;
  const stale = () => seq !== V.seq || S.mode !== 'vod';
  try {
    if (V.catsKind !== V.kind) {
      V.loading = 'Loading categories…';
      renderVod();
      await vod.loadCategories(vodAsk);
      if (stale()) return;
      V.catsKind = V.kind;
    }
    if (seriesId) {
      if (V.show?.seriesId !== seriesId) {
        V.loading = 'Loading episodes…';
        renderVod();
        await vod.loadShow(vodAsk, seriesId);
        if (stale()) return;
        V.focus = 0;
      }
    } else {
      // Nothing named: Continue watching if there is any, else the first category.
      const started = vod.continueList().some((x) => (V.kind === 'series' ? x.show : !x.show));
      const cat = arg || (started ? vod.CONTINUE : V.cats[0]?.id || vod.SEARCH);
      const key = `${V.kind}|${cat}|${cat === vod.SEARCH ? V.q : ''}`;
      if (V.itemsKey !== key || cat === vod.CONTINUE) {
        V.cat = cat;
        V.loading = cat === vod.SEARCH && V.q ? 'Searching…' : 'Loading…';
        renderVod();
        await vod.loadCategory(vodAsk);
        if (stale()) return;
        V.itemsKey = key;
        V.focus = V.backFocus?.[key] ?? 0;
      }
      history.replaceState(history.state, '', vodListPath());
    }
  } catch (e) {
    if (stale()) return;
    if (e.status === 401) return go(signInPath(), { replace: true });
    V.error = e.message || String(e);
  }
  V.loading = '';
  V.railFocus = Math.max(
    0,
    vodRailEntries().findIndex((r) => r.id === V.cat),
  );
  vod.setItemsView();
  renderVod({ scroll: true });
  if (V.cat === vod.SEARCH && !V.show && !V.q) $('vq')?.focus();
}

function renderVod({ scroll = false } = {}) {
  $('vod').classList.toggle('groups-open', V.pane === 'rail');
  renderVodRail();
  renderVodHead();
  renderVodItems(scroll);
}

function renderVodRail() {
  const rail = $('vod-rail');
  const entries = vodRailEntries();
  rail.innerHTML = '';
  const kinds = el('div', 'vod-kinds');
  entries.forEach((r, i) => {
    const focus = V.pane === 'rail' && i === V.railFocus ? ' focus' : '';
    if (r.kind) {
      const b = el('button', `chip${r.kind === V.kind ? ' cur' : ''}${focus}`, vod.kindName(r.kind));
      b.setAttribute('aria-pressed', String(r.kind === V.kind));
      b.onclick = () => pickVodRail(i);
      kinds.append(b);
      if (i === 1) rail.append(kinds);
      return;
    }
    const b = el('button', `${r.id === V.cat && !V.show ? 'cur' : ''}${focus}`, `<span>${esc(r.name)}</span>`);
    b.onclick = () => pickVodRail(i);
    rail.append(b);
  });
  railPager(rail);
  rail.querySelector('.focus')?.scrollIntoView({ block: 'nearest' });
}

function pickVodRail(i) {
  const r = vodRailEntries()[i];
  V.pane = 'items';
  V.focus = 0;
  if (r.kind) return go(`/vod/${r.kind === 'series' ? 'shows' : 'movies'}`, { replace: true });
  V.q = '';
  go(`/vod/${vodKindSeg()}/${encodeURIComponent(r.id)}`, { replace: true });
}

function vodTitle() {
  if (V.show) return V.show.name;
  if (V.cat === vod.CONTINUE) return 'Continue watching';
  if (V.cat === vod.SEARCH) return `Search ${vod.kindName(V.kind).toLowerCase()}`;
  return V.cats.find((c) => c.id === V.cat)?.name || vod.kindName(V.kind);
}

function renderVodHead() {
  const h = $('vod-head');
  const held = pickHeld();
  const searching = V.cat === vod.SEARCH && !V.show;
  const seasons = V.show ? vod.seasonsOf(V.show) : [];
  h.innerHTML = `<div id="vod-pick" class="pick-slot">${V.show ? '' : pickerHtml()}</div><button type="button" class="close-btn" id="vod-close" aria-label="Close, back to the picture">✕</button>
    ${V.show ? '<button type="button" class="close-btn" id="vod-back" aria-label="Back to the shows">‹</button>' : '<button type="button" class="close-btn vod-cats" id="vod-cats" aria-label="Categories">☰</button>'}
    <h2>${esc(vodTitle())}</h2>
    <input id="vq" class="filter" type="search" placeholder="${searching ? `Search all ${vod.kindName(V.kind).toLowerCase()}…` : 'Filter…'}" value="${esc(V.q)}" autocomplete="off" spellcheck="false" aria-label="${searching ? 'Search' : 'Filter'}">
    ${V.show?.plot ? `<p class="vod-plot">${esc([V.show.year, V.show.genre].filter(Boolean).join(' · '))}${V.show.year || V.show.genre ? ' — ' : ''}${esc(V.show.plot)}</p>` : ''}
    ${seasons.length > 1 ? `<div class="vod-seasons">${seasons.map((s) => `<button type="button" class="chip${s === V.season ? ' cur' : ''}" data-season="${s}">Season ${s}</button>`).join('')}</div>` : ''}
    <span class="hint" id="vod-count"></span>`;
  updateVodCount();
  $('vod-close').onclick = () => closeToPicture();
  if (held) pickSlot().querySelector('.cur')?.focus();
  if ($('vod-back')) $('vod-back').onclick = () => goBack();
  if ($('vod-cats'))
    $('vod-cats').onclick = () => {
      V.pane = V.pane === 'rail' ? 'items' : 'rail';
      renderVod();
    };
  h.querySelector('.vod-seasons')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-season]');
    if (!b) return;
    V.season = Number(b.dataset.season);
    V.focus = 0;
    vod.setItemsView();
    renderVodHead();
    renderVodItems(true);
  });
  const q = $('vq');
  let timer = 0;
  q.oninput = () => {
    V.q = q.value.trim();
    if (searching) {
      // The whole catalogue is on the server: ask once typing pauses.
      clearTimeout(timer);
      timer = setTimeout(searchVod, 450);
      return;
    }
    if (!V.show) history.replaceState(history.state, '', vodListPath());
    V.focus = 0;
    vod.setItemsView();
    updateVodCount();
    renderVodItems(true);
  };
  if (searching && document.activeElement?.id !== 'vq' && !V.q) setTimeout(() => $('vq')?.focus(), 0);
}

/** Search the whole catalogue for V.q; only the results re-render, so typing carries on. */
async function searchVod() {
  const seq = ++V.seq;
  history.replaceState(history.state, '', vodListPath());
  V.error = '';
  V.loading = V.q.length >= 2 ? 'Searching… (the first search on a big line takes a few seconds)' : '';
  updateVodCount();
  renderVodItems();
  try {
    await vod.loadCategory(vodAsk);
    if (seq !== V.seq) return;
    V.itemsKey = `${V.kind}|${vod.SEARCH}|${V.q}`;
  } catch (e) {
    if (seq !== V.seq) return;
    V.error = e.message || String(e);
  }
  V.loading = '';
  V.focus = 0;
  vod.setItemsView();
  updateVodCount();
  renderVodItems(true);
}

function updateVodCount() {
  const c = $('vod-count');
  if (!c) return;
  const n = V.view.length;
  const more = V.cat === vod.SEARCH && V.total > n ? ` of ${V.total.toLocaleString()} — add a word to narrow it` : '';
  c.textContent = V.loading ? '' : `${n.toLocaleString()}${more} · ◀ categories`;
}

function vodRowHtml(x, i) {
  const cls = `row vrow${i === V.focus && V.pane === 'items' ? ' focus' : ''}${x.id === S.playing?.id ? ' playing' : ''}`;
  const p = x.resume && x.dur ? x.resume / x.dur : vod.progressOf(x.id);
  const bar = p > 0.01 ? `<div class="bar"><i style="width:${(p * 100).toFixed(1)}%"></i></div>` : '';
  if (x.season != null && !x.show) {
    // An episode in its show.
    const meta = [vod.runtime(x.duration), x.plot].filter(Boolean).join(' · ');
    return `<div class="${cls} ep" data-i="${i}" role="option">
      <span class="no">${vod.epLabel(x)}</span>
      <span class="meta"><div class="nm">${esc(x.name)}</div><div class="pg">${esc(meta) || '&nbsp;'}</div>${bar}</span></div>`;
  }
  const name = x.show ? `${x.show.name} — ${vod.epLabel(x)}` : x.name;
  const bits = x.resume
    ? [`Resume at ${clock(x.resume)}${x.dur ? ` of ${clock(x.dur)}` : ''}`]
    : [x.year, x.rating ? `★ ${x.rating}` : '', V.cat === vod.SEARCH || V.cat === vod.CONTINUE ? x.group : ''].filter(
        Boolean,
      );
  return `<div class="${cls}" data-i="${i}" role="option">
    ${logo({ name, logo: x.logo || x.show?.logo }, 'logo poster')}
    <span class="meta"><div class="nm">${esc(name)}</div><div class="pg">${provTag(V.plId)}${esc(bits.join(' · ')) || '&nbsp;'}</div>${bar}</span>
    <span class="go">${x.kind === 'series' ? '›' : '▶'}</span></div>`;
}

function renderVodItems(scrollToFocus = false) {
  const box = $('vod-items');
  const rp = rowPx();
  if (V.loading || V.error || !V.view.length) {
    let msg;
    if (V.loading) msg = `<span class="spin" aria-hidden="true"></span>${esc(V.loading)}`;
    else if (V.error)
      msg = `<strong>That did not load.</strong> ${esc(V.error)} <button type="button" class="btn" id="vod-retry">Try again</button>`;
    else if (V.cat === vod.CONTINUE && !V.show)
      msg = `Nothing started yet. Pick a ${V.kind === 'series' ? 'show' : 'movie'} from a category on the left, and it waits here until you finish it.`;
    else if (V.cat === vod.SEARCH && !V.show)
      msg = V.q.length < 2 ? 'Type a title (two letters or more).' : `Nothing matches "${esc(V.q)}".`;
    else if (V.local && !V.local[V.kind].length) msg = `This playlist has no ${vod.kindName(V.kind).toLowerCase()}.`;
    else msg = V.q ? `Nothing here matches "${esc(V.q)}".` : 'Nothing here.';
    box.innerHTML = `<div class="empty">${msg}</div>`;
    const r = $('vod-retry');
    if (r) r.onclick = () => ((V.itemsKey = ''), (V.catsKind = null), render(location.pathname + location.search));
    return;
  }
  let spacer = box.querySelector('.spacer');
  if (!spacer) {
    box.innerHTML = '';
    spacer = el('div', 'spacer');
    box.append(spacer);
  }
  spacer.style.height = `${V.view.length * rp + 8}px`;
  if (scrollToFocus) {
    const top = V.focus * rp;
    if (top < box.scrollTop || top + rp > box.scrollTop + box.clientHeight)
      box.scrollTop = top - box.clientHeight / 2 + rp / 2;
  }
  const first = Math.max(0, Math.floor(box.scrollTop / rp) - 4);
  const last = Math.min(V.view.length, Math.ceil((box.scrollTop + box.clientHeight) / rp) + 4);
  const rows = [];
  for (let i = first; i < last; i++)
    rows.push(vodRowHtml(V.view[i], i).replace('role="option"', `role="option" style="top:${i * rp + 4}px"`));
  for (const r of box.querySelectorAll('.row')) r.remove();
  spacer.insertAdjacentHTML('afterend', rows.join(''));
}

$('vod-items').addEventListener('scroll', () => S.mode === 'vod' && renderVodItems());
$('vod-items').addEventListener('click', (e) => {
  const r = e.target.closest('.row');
  if (!r) return;
  V.focus = Number(r.dataset.i);
  V.pane = 'items';
  openVodItem(V.view[V.focus], { close: true });
});

/** A show opens; a film or an episode plays (and, from a click, the screen closes). */
function openVodItem(x, { close = false } = {}) {
  if (!x) return;
  if (x.kind === 'series' && x.seriesId != null) {
    V.backFocus = { ...(V.backFocus || {}), [V.itemsKey]: V.focus };
    V.q = '';
    return go(`/vod/show/${x.seriesId}`);
  }
  const show = V.show && x.season != null ? V.show : x.show || null;
  if (x.id !== S.playing?.id) playVod(x, { show });
  else if (S.vod && $('video').paused)
    $('video')
      .play()
      .catch(() => {});
  if (close) closeToPicture();
  else renderVodItems();
}

function vodMove(step) {
  if (V.pane === 'rail') {
    V.railFocus = Math.min(vodRailEntries().length - 1, Math.max(0, V.railFocus + step));
    return renderVodRail();
  }
  if (!V.view.length) return;
  V.focus = Math.min(V.view.length - 1, Math.max(0, V.focus + step));
  renderVodItems(true);
}

/* ---------------------------------------------------------------- TV guide */

const G = { row: 0, top: 0, start: 0, focusT: 0, q: '', favs: false, list: [] };
const SLOT = 30 * 60_000;

/**
 * The guide's rows: favorites only when that is switched on (a TV with a few
 * hundred channels should not need scrolling to reach the ones you watch),
 * else the open group, where Favorites as the group means everything.
 */
function guideChannels() {
  const base = G.favs ? favList() : S.group === FAV ? S.live : groupList();
  return filterChannels(base, G.q);
}

function guidePath() {
  const p = new URLSearchParams();
  if (G.favs) p.set('only', 'favorites');
  if (G.q) p.set('q', G.q);
  return p.size ? `/guide?${p}` : '/guide';
}

function syncGuideFav() {
  paintPicker();
  const b = $('gfav');
  b.classList.toggle('on', G.favs);
  b.setAttribute('aria-pressed', String(G.favs));
  b.textContent = G.favs ? `★ Favorites (${favCount()})` : '☆ Favorites only';
}

function setGuideFavs(on) {
  G.favs = on;
  store.prefs.write('guideFavs', on);
  G.list = guideChannels();
  G.row = Math.max(0, G.list.indexOf(S.playing));
  G.top = 0;
  history.replaceState(history.state, '', guidePath());
  syncGuideFav();
  renderGuide();
}

function openGuide() {
  closeAll();
  hideChrome();
  S.mode = 'guide';
  syncNav();
  $('guide').hidden = false;
  G.list = guideChannels();
  G.row = Math.max(0, G.list.indexOf(S.playing));
  G.top = 0;
  $('gq').value = G.q;
  syncGuideFav();
  history.replaceState(history.state, '', guidePath());
  G.start = Math.floor((Date.now() - SLOT / 2) / SLOT) * SLOT;
  G.focusT = Date.now();
  // The picture keeps playing, in the preview corner.
  $('guide-info').append($('video'));
  renderGuide();
}

function guideDims() {
  const grid = $('guide-grid');
  const chW =
    $('guide-grid').querySelector('.g-ch')?.offsetWidth ||
    (innerWidth < 700 ? 120 : parseFloat(getComputedStyle(document.documentElement).fontSize) * 15);
  const rowH = parseFloat(getComputedStyle(document.documentElement).fontSize) * 3.6;
  const span = (innerWidth < 700 ? 2 : 3) * 3600_000;
  return { grid, chW, rowH, span, pxPerMs: (grid.clientWidth - chW) / span };
}

function focusedProgramme() {
  const ch = G.list[G.row];
  const list = S.epg.get(ch?.id) || [];
  const i = indexAt(list, G.focusT);
  return { ch, list, i, p: list[i] || null };
}

function renderGuide() {
  const { grid, chW, rowH, span, pxPerMs } = guideDims();
  const end = G.start + span;
  const visRows = Math.ceil((grid.clientHeight - 40) / rowH);
  if (G.row < G.top) G.top = G.row;
  if (G.row >= G.top + visRows - 1) G.top = G.row - visRows + 2;
  G.top = Math.max(0, G.top);
  const chans = G.list.slice(G.top, G.top + visRows + 1);
  ensureEpg(chans);

  let times = '';
  for (let t = G.start; t < end; t += SLOT)
    times += `<span style="left:${(t - G.start) * pxPerMs}px">${hhmm(t)}</span>`;
  const nowX = chW + (Date.now() - G.start) * pxPerMs;
  let rows = '';
  chans.forEach((c, k) => {
    const r = G.top + k;
    const list = S.epg.get(c.id) || [];
    let cells = '';
    const inWin = list.filter((p) => p.stop > G.start && p.start < end);
    for (const p of inWin) {
      const x0 = Math.max(p.start, G.start);
      const x1 = Math.min(p.stop, end);
      const on = p.start <= Date.now() && Date.now() < p.stop;
      const focus = r === G.row && p.start <= G.focusT && G.focusT < p.stop;
      cells += `<div class="g-p${p.stop <= Date.now() ? ' past' : ''}${on ? ' on' : ''}${focus ? ' focus' : ''}" data-r="${r}" data-t="${p.start}" style="left:${chW + (x0 - G.start) * pxPerMs + 2}px;width:${Math.max(4, (x1 - x0) * pxPerMs - 4)}px">${esc(p.title)}</div>`;
    }
    if (!inWin.length) {
      cells = `<div class="g-p nodata${r === G.row ? ' focus' : ''}" data-r="${r}" style="left:${chW + 2}px;width:${span * pxPerMs - 4}px">${dataOf(c)?.epgUrl ? (S.epgAsked.has(c.id) ? 'No information' : 'Loading…') : esc(c.name)}</div>`;
    }
    const out = leaving.get(c.id);
    rows += `<div class="g-row${out ? ' leaving' : ''}" style="top:${k * rowH}px${out ? `;animation-delay:-${Date.now() - out.at}ms` : ''}"><div class="g-ch" data-r="${r}"><span class="no">${c.chno ?? r + 1}</span>${logo(c, 'logo')}<span class="nm">${esc(c.name)}${provTag(c.pl)}</span></div>${cells}</div>`;
  });
  if (!G.list.length) {
    grid.innerHTML = `<div class="empty">${waitingMsg() || (G.favs && !favCount() ? 'No favorites yet. Press F on a channel (or tap ☆) to add one, or switch Favorites off.' : `No channel here matches "${esc(G.q)}".`)}</div>`;
    return renderGuideInfo();
  }
  grid.innerHTML = `<div class="g-times">${times}</div>${nowX > chW ? `<div class="g-now" style="left:${nowX}px"></div>` : ''}<div class="g-rows">${rows}</div>`;
  grid.querySelector('.g-times').style.left = `${chW}px`;
  renderGuideInfo();
}

function renderGuideInfo() {
  const { ch, p } = focusedProgramme();
  const info = $('guide-info');
  let text = info.querySelector('.gi-text');
  if (!text) {
    text = el('div', 'gi-text');
    info.prepend(text);
  }
  if (!info.querySelector('.preview')) {
    const pv = el('div', 'preview');
    pv.append($('video'));
    info.append(pv);
  }
  if (!ch) return (text.innerHTML = '');
  const can = p && p.stop <= Date.now() && ch.catchup;
  text.innerHTML = `<div class="times">${esc(ch.name)} ${provTag(ch.pl)}${ch.catchup ? ' · catch-up' : ''}</div>
    <h2>${esc(p?.title || ch.name)}</h2>
    ${p ? `<div class="times">${new Date(p.start).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} · ${hhmm(p.start)} – ${hhmm(p.stop)}${p.category ? ` · ${esc(p.category)}` : ''}${can ? ' · OK to watch from the start' : ''}</div>` : ''}
    ${p?.desc ? `<p>${esc(p.desc)}</p>` : ''}`;
}

$('guide-close').addEventListener('click', () => closeToPicture());

$('gfav').addEventListener('click', () => setGuideFavs(!G.favs));

$('gq').addEventListener('input', () => {
  G.q = $('gq').value.trim();
  G.list = guideChannels();
  G.row = 0;
  G.top = 0;
  history.replaceState(history.state, '', guidePath());
  renderGuide();
});

function guideMove(dr, dt) {
  const { span } = guideDims();
  if (dr) G.row = Math.min(G.list.length - 1, Math.max(0, G.row + dr));
  if (dt) {
    const { list, i } = focusedProgramme();
    const p = list[i];
    if (dt > 0) G.focusT = p ? p.stop + 1 : G.focusT + SLOT;
    else G.focusT = p && list[i - 1] ? list[i - 1].start + 1 : G.focusT - SLOT;
    G.focusT = Math.max(Date.now() - GUIDE_BACK, G.focusT);
    if (G.focusT >= G.start + span - SLOT / 2) G.start += SLOT * Math.ceil((G.focusT - (G.start + span) + SLOT) / SLOT);
    if (G.focusT < G.start) G.start = Math.floor(G.focusT / SLOT) * SLOT;
  }
  renderGuide();
}

/** OK in the guide. `close`: a click, which means watch it now, full screen. */
function guideOk({ close = false } = {}) {
  const { ch, p } = focusedProgramme();
  if (!ch) return;
  if (p && p.stop <= Date.now() && ch.catchup) {
    const url = catchupUrl(ch, dataOf(ch).source, p.start, p.stop, dataOf(ch).account?.timeZone);
    if (url) {
      play(ch, { url, programme: p });
      return close && closeToPicture();
    }
  }
  if (p && p.start > Date.now()) return; // the future cannot be watched yet
  if (ch.id === S.playing?.id && !S.catchup) return close ? closeToPicture() : back();
  play(ch);
  if (close) closeToPicture();
}

$('guide-grid').addEventListener('click', (e) => {
  const cell = e.target.closest('[data-r]');
  if (!cell) return;
  const r = Number(cell.dataset.r);
  const t = Number(cell.dataset.t);
  const same = r === G.row && (!t || (G.focusT >= t && focusedProgramme().p?.start === t));
  G.row = r;
  if (t) G.focusT = t + 1;
  if (same) guideOk({ close: true });
  else renderGuide();
});
$('guide-grid').addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) guideMove(0, e.deltaX > 0 ? 1 : -1);
    else guideMove(e.deltaY > 0 ? 1 : -1, 0);
  },
  { passive: false },
);

/* ------------------------------------------------------- setup + settings */

// The footer scrolls with the sheet, under the card, rather than sitting on
// top of it: on a 540px-tall TV a docked footer covered the sign-in button.
// Every render replaces the sheet's markup, so the node is re-appended after.
const ringDock = document.querySelector('.ring-dock');
const dockFooter = () => ringDock && $('sheet').append(ringDock);

/** Add a playlist, or (`edit`) change the name, address, login or guide of one. */
function openSetup(first = true, edit = null) {
  closeAll();
  S.mode = 'sheet';
  $('sheet').dataset.screen = 'settings';
  $('sheet').dataset.view = 'form';
  delete $('sheet').dataset.ad;
  syncNav();
  const sheet = $('sheet');
  sheet.hidden = false;
  const src = edit?.source || {};
  const isFile = src.type === 'text' || Boolean(src.file);
  let tab = isFile ? 'file' : src.type === 'xtream' ? 'xtream' : 'm3u';
  const verb = edit ? 'Save' : 'Add playlist';
  const tabs = { m3u: 'M3U playlist', xtream: 'Xtream Codes', file: 'File' };
  const where = !api.serverInfo.public
    ? 'Running locally: nothing leaves this machine.'
    : account.current()
      ? 'Your playlists are stored encrypted in your account and are there wherever you sign in. An M3U file goes there too.'
      : 'Your playlist and login are kept in this browser only.';
  sheet.innerHTML = `<div class="card">
    <h1><img src="/icon.svg" alt="">${edit ? 'Edit playlist' : 'hdtilt'}</h1>
    ${
      edit
        ? ''
        : `<p class="sub">${first ? 'Add your playlist to start watching. hdtilt is a player: it comes with no channels.' : 'Add a playlist'}</p>
    <p class="sub">No playlist yet? <a href="https://ch4nnels.com" target="_blank" rel="noopener">Compare IPTV services on ch4nnels.com</a></p>`
    }
    <div class="tabs" role="tablist">${Object.entries(tabs)
      .map(([k, t]) => `<button type="button" class="${k === tab ? 'on' : ''}" data-tab="${k}">${t}</button>`)
      .join('')}</div>
    <form id="addf">
      <label for="f-name">Name</label><input class="field" id="f-name" placeholder="My TV" value="${esc(edit ? edit.name : S.playlists.length ? '' : 'My TV')}">
      <div data-pane="m3u"><label for="f-url">Playlist URL</label><input class="field" id="f-url" inputmode="url" placeholder="https://provider.example/playlist.m3u" value="${esc(isFile ? '' : src.url)}"></div>
      <div data-pane="xtream">
        <label for="f-server">Server</label><input class="field" id="f-server" inputmode="url" placeholder="http://provider.example:8080" value="${esc(src.server)}">
        <label for="f-user">Username</label><input class="field" id="f-user" autocomplete="off" value="${esc(src.username)}">
        <label for="f-pass">Password</label><input class="field" id="f-pass" type="password" autocomplete="off" value="${esc(src.password)}">
      </div>
      <div data-pane="file"><label for="f-file">M3U file${isFile ? ` (leave empty to keep ${src.file ? esc(src.file) : 'the one you have'})` : ''}</label><input class="field" id="f-file" type="file" accept=".m3u,.m3u8,audio/x-mpegurl,application/vnd.apple.mpegurl,text/plain"></div>
      <label for="f-epg">TV guide URL (XMLTV, optional)</label><input class="field" id="f-epg" inputmode="url" placeholder="Read from the playlist when it names one" value="${esc(src.epg)}">
      <div class="err" id="f-err" role="alert"></div>
      <div class="actions"><button class="btn primary" type="submit">${verb}</button><button class="btn" type="button" id="f-anyway" hidden>Save it anyway</button>${first ? '' : '<button class="btn" type="button" id="f-cancel">Cancel</button>'}</div>
    </form>
    <p class="note">${where} ${api.serverInfo.public ? 'Streams this page cannot reach directly pass through hdtilt.com. Prefer nothing in between? Get the <a href="https://github.com/profullstack/hdtilt.com#install" target="_blank" rel="noopener">desktop app or CLI</a>.' : ''} Open source: <a href="https://github.com/profullstack/hdtilt.com" target="_blank" rel="noopener">github.com/profullstack/hdtilt.com</a></p>
  </div>`;
  dockFooter();
  const showTab = () => {
    for (const x of sheet.querySelectorAll('[data-tab]')) x.classList.toggle('on', x.dataset.tab === tab);
    for (const p of sheet.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== tab;
  };
  showTab();
  sheet.querySelectorAll('[data-tab]').forEach((b) => {
    b.onclick = () => {
      tab = b.dataset.tab;
      showTab();
    };
  });
  $('f-cancel')?.addEventListener('click', () => back());

  /** The source as typed, or throws what is missing. */
  const typed = async () => {
    const epg = $('f-epg').value.trim();
    let source;
    if (tab === 'm3u') {
      source = { type: 'm3u', url: $('f-url').value.trim() };
      if (!/^https?:\/\//i.test(source.url)) throw new Error('Paste the full playlist URL, starting with http');
    } else if (tab === 'xtream') {
      source = {
        type: 'xtream',
        server: $('f-server').value.trim(),
        username: $('f-user').value.trim(),
        password: $('f-pass').value,
      };
      if (!(source.server && source.username && source.password))
        throw new Error('Server, username and password are all needed');
    } else {
      const file = $('f-file').files[0];
      if (!file && !isFile) throw new Error('Choose a file');
      source = file ? { type: 'text', text: await file.text(), file: file.name } : { ...src };
      delete source.epg;
    }
    if (epg) source.epg = epg;
    return source;
  };

  const submit = async ({ anyway = false } = {}) => {
    const err = $('f-err');
    const btn = sheet.querySelector('.primary');
    err.textContent = '';
    $('f-anyway').hidden = true;
    let loading = false;
    try {
      const source = await typed();
      const name = $('f-name').value.trim() || edit?.name || 'My TV';
      const text = JSON.stringify(source);
      const twin = S.playlists.find((p) => p.id !== edit?.id && JSON.stringify(p.source) === text);
      if (twin) throw new Error(`You already have this playlist: ${twin.name}`);
      const pl = { id: edit?.id || `p${Date.now().toString(36)}`, name, source };
      const moved = !edit || JSON.stringify(edit.source) !== text;
      if (moved && !anyway) {
        btn.disabled = true;
        btn.textContent = 'Loading channels…';
        loading = true;
        if (source.type === 'text') {
          await loadLocalFile(pl);
          if (keepsFiles()) pl.source = await fileToAccount(source);
        } else await loadFresh(pl);
        loading = false;
      } else if (moved) {
        // Kept although it did not load: nothing of the old address stays.
        await store.del(`ch:${pl.id}`);
        S.sets.delete(pl.id);
        S.trouble.set(pl.id, 'It did not load when it was saved.');
      }
      await keepPlaylist(pl, Boolean(edit));
    } catch (ex) {
      err.textContent = ex.message;
      $('f-anyway').hidden = !loading || tab === 'file';
      btn.disabled = false;
      btn.textContent = verb;
    }
  };
  $('addf').onsubmit = (e) => {
    e.preventDefault();
    submit();
  };
  $('f-anyway').onclick = () => submit({ anyway: true });
  setTimeout(() => (edit ? $('f-name') : $('f-url'))?.focus(), 50);
}

/** Store a new or changed playlist, here and in the account, and go where it can be seen. */
async function keepPlaylist(pl, existing) {
  if (existing) S.playlists = S.playlists.map((p) => (p.id === pl.id ? pl : p));
  else S.playlists = [...S.playlists, pl];
  if (S.pl?.id === pl.id) S.pl = pl;
  await savePlaylists();
  const saved = await account.saveLibrary().then(
    () => true,
    () => false,
  );
  if (!saved) toast(`${pl.name} is kept on this device; it goes to your account as soon as we reach it.`);
  if (existing || S.trouble.has(pl.id)) {
    if (saved) toast(`${pl.name} saved`);
    if (S.pl) buildGroups();
    return go('/settings', { replace: true });
  }
  // The new one plays, and the lists show it: next to the others, or picked.
  if (S.scope !== EVERY) setScope(pl.id);
  await usePlaylist(pl);
  go(watchPath(), { replace: true });
}

const MARKS = ['ch', 'fav', 'pin', 'recent'];
const savePlaylists = () =>
  store.set(
    'playlists',
    S.playlists.filter((p) => p.source.type !== 'saved'),
  );

/** Signed in to a server that has accounts: files go there, like everything else. */
const keepsFiles = () => Boolean(api.serverInfo.accounts && account.current());

/** Move a file into the account: from here on it is an M3U at an address of its own. */
async function fileToAccount(source) {
  const next = { type: 'm3u', url: await account.storeFile(source.text), file: source.file || 'playlist.m3u' };
  if (source.epg) next.epg = source.epg;
  return next;
}

async function loadLocalFile(pl) {
  const { channelsFromM3u } = await import('../../src/core/sources.js');
  const { channels, epgUrl } = await channelsFromM3u(pl.source.text);
  if (!channels.length) throw new Error('no channels found in that file');
  const data = { channels, epgUrl: pl.source.epg || epgUrl, source: pl.source, account: null };
  await store.set(`ch:${pl.id}`, { at: Date.now() + 1e12, data });
  setData(pl, data);
}

const onSettings = () => S.mode === 'sheet' && $('sheet').dataset.view === 'playlists';

/** "Stored in your account", or what stands in the way of that. */
function paintSaved() {
  const box = S.mode === 'sheet' && $('saved');
  if (!box) return;
  const e = account.saveError;
  box.classList.toggle('bad', Boolean(e));
  box.textContent = !account.current()
    ? ''
    : !e
      ? '✓ Stored in your account'
      : e.status === 423
        ? 'Your key vault is locked, so changes wait on this device. Unlock it in Account.'
        : `Not in your account yet (${e.message}). We keep trying.`;
}

/** One line about a playlist: what it is, how much is in it, until when. */
function playlistFacts(p) {
  if (S.trouble.has(p.id)) return `<span class="bad">Did not load: ${esc(S.trouble.get(p.id))}</span>`;
  const set = S.sets.get(p.id);
  const kind = { saved: 'this computer', text: 'File, on this device only', xtream: 'Xtream', m3u: 'M3U' }[
    p.source.type
  ];
  let host = p.source.file || '';
  try {
    host ||= new URL(p.source.url || p.source.server).hostname;
  } catch {}
  const acct = set?.data.account;
  return [
    kind,
    host,
    set ? `${set.live.length.toLocaleString()} channels` : 'loading…',
    acct?.status,
    acct?.expiresAt && `expires ${new Date(acct.expiresAt).toLocaleDateString()}`,
    acct?.maxConnections && `${acct.activeConnections}/${acct.maxConnections} connections`,
  ]
    .filter(Boolean)
    .map(esc)
    .join(' · ');
}

/** `keep`: only the rows changed, so the remote stays on the button it was on. */
function openSettings({ keep = false } = {}) {
  const at = document.activeElement;
  const held = keep && at?.dataset?.a ? [at.closest('.pl')?.dataset.id, at.dataset.a] : null;
  const rows = S.playlists
    .map(
      (p) => `<div class="pl" data-id="${esc(p.id)}">
      <div class="pl-text"><span class="nm">${esc(p.name)}</span><span class="ty">${playlistFacts(p)}</span></div>
      <div class="pl-acts"><button class="btn" data-a="use">Watch</button>${p.source.type === 'saved' ? '' : '<button class="btn" data-a="edit">Edit</button>'}${p.source.type === 'text' ? (keepsFiles() ? '<button class="btn" data-a="store">Store in account</button>' : '') : '<button class="btn" data-a="refresh">Refresh</button>'}${p.source.type === 'saved' ? '' : '<button class="btn" data-a="remove">Remove</button>'}</div></div>`,
    )
    .join('');
  if (keep) {
    // Mid-question ("Really remove?") or mid-refresh, the row stays as it is.
    if ($('sheet').querySelector('.pl [data-busy]')) return;
    $('pls').innerHTML = rows;
    if (held)
      [...$('pls').querySelectorAll('.pl')]
        .find((x) => x.dataset.id === held[0])
        ?.querySelector(`[data-a="${held[1]}"]`)
        ?.focus();
    return;
  }
  closeAll();
  S.mode = 'sheet';
  $('sheet').dataset.screen = 'settings';
  $('sheet').dataset.view = 'playlists';
  // The only screen that carries the ad (never the home/setup screen).
  $('sheet').dataset.ad = '1';
  syncNav();
  const sheet = $('sheet');
  sheet.hidden = false;
  sheet.innerHTML = `<div class="card">
    <h1><img src="/icon.svg" alt="">Settings</h1>
    <h2>Playlists</h2><div id="pls">${rows || '<p class="sub">None yet.</p>'}</div>
    <p class="sub saved" id="saved"></p>
    <div class="actions"><button class="btn primary" id="s-add">Add playlist</button><button class="btn" id="s-close">Close</button></div>
    ${S.playing ? `<h2>Now playing</h2><p class="sub">${esc(S.playing.name)} · <button class="btn" id="s-copy">Copy stream URL</button></p>` : ''}
    <h2>Remote and keyboard</h2>
    <p class="sub">↑ ↓ change channel · OK channel list · Space play/pause · + − volume · ◀ groups · G guide · ☆ or F favorite · 0–9 channel number · ⌫ last channel · / or ↑ from the top row: filter, the playlist picker, and the guide’s ☆ Favorites only · M mute · Esc back</p>
    <p class="note">hdtilt ${esc(api.serverInfo.version)} · open source, MIT · <a href="https://github.com/profullstack/hdtilt.com" target="_blank" rel="noopener">source</a> · CLI, TUI, MCP and API included</p>
  </div>`;
  dockFooter();
  paintSaved();
  $('s-add').onclick = () => go('/settings/add');
  $('s-close').onclick = () => back();
  $('s-copy')?.addEventListener('click', () => navigator.clipboard?.writeText(S.playing.url));
  $('pls').onclick = (e) => {
    const b = e.target.closest('[data-a]');
    const pl = b && S.playlists.find((p) => p.id === b.closest('.pl').dataset.id);
    if (pl) playlistAction(pl, b);
  };
}

async function playlistAction(pl, b) {
  const act = b.dataset.a;
  if (act === 'edit') return go(`/settings/edit/${encodeURIComponent(pl.id)}`);
  if (act === 'use') {
    // Watch this one: the lists show it alone until "All" is picked again.
    if (S.playlists.length > 1) setScope(pl.id);
    S.trouble.delete(pl.id);
    await usePlaylist(pl);
    if (S.sets.has(pl.id)) go(watchPath(), { replace: true });
    return;
  }
  if (act === 'store') {
    // A file from before files could be stored: moved only when its owner says so.
    b.dataset.busy = '1';
    b.textContent = 'Storing…';
    try {
      const source = await fileToAccount(pl.source);
      delete b.dataset.busy;
      await keepPlaylist({ ...pl, source }, true);
    } catch (e) {
      delete b.dataset.busy;
      toast(`${pl.name}: ${e.message}`);
      if (onSettings()) openSettings({ keep: true });
    }
    return;
  }
  if (act === 'refresh') {
    b.dataset.busy = '1';
    b.textContent = '…';
    let why = '';
    try {
      await loadFresh(pl);
    } catch (e) {
      why = e.message || String(e);
      if (!S.sets.has(pl.id)) S.trouble.set(pl.id, why);
    }
    delete b.dataset.busy;
    toast(why ? `${pl.name}: ${why}` : `${pl.name} is up to date`);
    if (onSettings()) openSettings({ keep: true });
    return;
  }
  // Remove asks once more, in place: TV browsers swallow confirm().
  if (!b.dataset.busy) {
    b.dataset.busy = '1';
    b.textContent = 'Really remove?';
    b.classList.add('danger');
    setTimeout(() => {
      if (!b.isConnected) return;
      delete b.dataset.busy;
      b.textContent = 'Remove';
      b.classList.remove('danger');
    }, 5000);
    return;
  }
  delete b.dataset.busy;
  store.prefs.write('deletedPlaylists', [...new Set([...(store.prefs.read('deletedPlaylists', null) || []), pl.id])]);
  await dropPlaylist(pl.id);
  const saved = await account.saveLibrary().then(
    () => true,
    () => false,
  );
  toast(saved ? `${pl.name} removed` : `${pl.name} removed here; your account follows as soon as we reach it.`);
  if (!S.playlists.length) return go('/settings/add', { replace: true });
  if (onSettings()) openSettings({ keep: true });
}

/** Everything this device has of a playlist, gone; what was playing from it stops. */
async function dropPlaylist(id) {
  S.playlists = S.playlists.filter((p) => p.id !== id);
  await savePlaylists();
  for (const k of [...MARKS, 'vodhist']) await store.del(`${k}:${id}`);
  S.sets.delete(id);
  S.trouble.delete(id);
  forgetGuide(id);
  if (S.scope === id) setScope(EVERY);
  if (S.previous?.pl === id) S.previous = null;
  if (S.playing?.pl === id || S.vod?.plId === id) {
    S.current = null;
    S.attached?.destroy();
    S.attached = null;
    $('video').removeAttribute('src');
    S.playing = null;
    S.vod = null;
    S.catchup = null;
  }
  await loadMarks();
  if (S.pl?.id === id) {
    S.pl = firstPlaylist();
    if (S.pl) store.prefs.write('current', S.pl.id);
  }
  buildGroups();
}

/* ---------------------------------------------------------------- home */
// Where signing in lands. The library and the playlist load behind it (a big
// Xtream line takes a while to list), and the ways in open once they have.

const HOME = { pl: null, loading: null, error: null, retry: 0 };

/** Load `pl` (or, with none, sync the account's library and take its current one) without blocking. */
function loadInBackground(pl = null) {
  if (HOME.loading) return HOME.loading;
  Object.assign(HOME, { pl, error: null, retry: 0 });
  const run = (async () => {
    if (!pl) {
      // A locked vault (423) does not stop the app: the device keeps playing its
      // own copy and Account says how to unlock.
      if (account.current())
        await retrying(() => account.refreshLibrary()).catch((e) => {
          if (e.status !== 423) throw e;
          toast('Your key vault is locked: unlock it in Account to get your playlists');
        });
      pl = firstPlaylist();
      if (!pl) return;
      HOME.pl = pl;
      refreshHome();
    }
    await usePlaylist(pl, { background: true });
  })()
    .catch((e) => {
      HOME.error = e;
    })
    .finally(() => {
      HOME.loading = null;
      refreshHome();
    });
  HOME.loading = run;
  refreshHome();
  return run;
}

const onHome = () => S.mode === 'sheet' && $('sheet').dataset.screen === 'home';
const refreshHome = () => onHome() && openHome();

function openHome() {
  if (HOME.error?.status === 401) {
    HOME.error = null;
    return go(signInPath(), { replace: true });
  }
  const ready = Boolean(S.pl && S.sets.size && !HOME.loading);
  if (!ready && !HOME.loading && !HOME.error) {
    if (!S.playlists.length && !account.current()) return go('/settings/add', { replace: true });
    loadInBackground(S.pl || null);
  }
  if (!HOME.loading && !HOME.error && !S.pl) return go('/settings/add', { replace: true });
  const pl = HOME.pl || S.pl;
  const u = account.current();
  const was = document.activeElement?.dataset?.home;
  const last = ready ? lastChannel() : null;
  let status;
  if (ready)
    status = `<strong>${esc(S.scope === EVERY ? S.playlists.map((p) => p.name).join(' + ') : plName(S.scope))}</strong> · ${S.live.length.toLocaleString()} channels · ${favCount()} favorite${favCount() === 1 ? '' : 's'}`;
  else if (HOME.error)
    status = `<strong>Could not load ${esc(pl?.name || 'your playlists')}</strong> ${esc(HOME.error.message)}`;
  else
    status = `<span class="spin" aria-hidden="true"></span>${pl ? `Loading <strong>${esc(pl.name)}</strong>…` : 'Fetching your playlists…'} ${HOME.retry ? `The server is busy, trying again (${HOME.retry}).` : 'A big playlist takes a moment.'}`;
  const off = ready ? '' : ' disabled';
  const sh = sheet(
    'home',
    `<h1><img src="/icon.svg" alt="">${u ? `Welcome, ${esc(u.username || u.email)}` : 'hdtilt'}</h1>
    <p class="home-status${HOME.error ? ' err' : ''}" role="status">${status}</p>
    <div class="home-tiles">
      ${HOME.error ? '<button class="btn primary" data-home="retry">Try again</button>' : `<button class="btn primary" data-home="watch"${last ? '' : ' disabled'}>▶ ${last ? `Watch ${esc(last.name)}` : 'Watch'}</button>`}
      <button class="btn" data-home="favs"${off}>★ Favorites</button>
      <button class="btn" data-home="live"${off}>Live TV</button>
      <button class="btn" data-home="vod"${off}>Movies &amp; Shows</button>
      <button class="btn" data-home="guide"${off}>TV guide</button>
      <button class="btn" data-home="settings">Playlists</button>
    </div>`,
  );
  sh.querySelector('.home-tiles').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    const act = b.dataset.home;
    if (act === 'retry') return loadInBackground(HOME.pl);
    if (act === 'settings') return go('/settings');
    // The picture starts behind whatever opens, the way it always does.
    if (!S.playing) play(lastChannel());
    if (act === 'watch') return go(watchPath(), { replace: true });
    go({ favs: '/favorites', live: '/channels', guide: '/guide', vod: '/vod' }[act]);
  };
  // Keep the remote where it was, except that the moment the channels arrive it goes to Watch.
  const enabled = [...sh.querySelectorAll('.home-tiles button:not([disabled])')];
  const keep = HOME.shownReady === ready && enabled.find((b) => b.dataset.home === was);
  HOME.shownReady = ready;
  (keep || enabled[0])?.focus();
}

/** Arrow keys on the home screen: one row of buttons, Up from it to the nav. */
function homeKey(e) {
  const btns = [...$('sheet').querySelectorAll('.home-tiles button:not([disabled])')];
  const i = btns.indexOf(document.activeElement);
  const k = e.key;
  // Home is where you start: there is no picture behind it to go back to yet.
  if (k === 'Escape' || k === 'GoBack' || k === 'BrowserBack' || BACK_CODES.has(e.keyCode)) e.preventDefault();
  else if (k === 'ArrowUp' && i <= 0) focusNav();
  else if (k === 'ArrowRight' || k === 'ArrowDown') btns[Math.min(btns.length - 1, i + 1)]?.focus();
  else if (k === 'ArrowLeft' || k === 'ArrowUp') btns[Math.max(0, i - 1)]?.focus();
  else return false;
  e.preventDefault();
  return true;
}

/**
 * Up and Down on every other sheet (sign-in, settings): one control to the
 * next, fields included, since a text field keeps the arrows to itself and a
 * remote has no Tab. Up from the first control goes to the nav.
 */
function sheetKey(e) {
  const k = e.key;
  if ((k !== 'ArrowUp' && k !== 'ArrowDown') || onHome()) return false;
  const t = e.target;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.type === 'range') return false;
  const all = [
    ...$('sheet').querySelectorAll(
      'input:not([type=hidden]):not([disabled]), button:not([disabled]), a[href], select, textarea',
    ),
  ].filter((x) => x.getClientRects().length);
  if (!all.length) return false;
  const i = all.indexOf(t);
  if (k === 'ArrowUp' && i <= 0) {
    if (t instanceof HTMLInputElement) t.blur();
    focusNav();
  } else {
    const next = all[k === 'ArrowDown' ? Math.min(all.length - 1, i + 1) : i - 1];
    next.focus();
    // focus() leaves a half-visible control where it is.
    next.scrollIntoView({ block: 'nearest' });
  }
  e.preventDefault();
  return true;
}

/* ------------------------------------------------------------- account */

function sheet(screen, html) {
  closeAll();
  S.mode = 'sheet';
  const sh = $('sheet');
  sh.dataset.screen = screen;
  delete sh.dataset.view;
  delete sh.dataset.ad;
  sh.hidden = false;
  sh.innerHTML = `<div class="card">${html}</div>`;
  dockFooter();
  syncNav();
  setTimeout(() => sh.querySelector('input')?.focus(), 50);
  return sh;
}

const busy = async (btn, label, fn) => {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
};

/** The shared profile fields (@profullstack/profile); the form already has its own email box. */
const PROFILE_FIELDS = ['first_name', 'last_name', 'company_domain', 'job_title', 'linkedin_url'];
const profileFields = (values = {}, importOpenProfile = false) =>
  // split/join rather than replaceAll: the bundler lowers syntax to our browser
  // floor but never polyfills methods, and String.replaceAll is Chromium 85. A
  // Fire TV WebView throws here, on the first screen, and the page stays blank.
  renderProfileFields({ fields: PROFILE_FIELDS, idPrefix: 'a-', values, importOpenProfile })
    .split('<input ')
    .join('<input class="field" ');
const profileValues = (form) => Object.fromEntries(PROFILE_FIELDS.map((n) => [n, form.elements[n].value.trim()]));

function bindOpenProfileImporter(form) {
  const box = form?.querySelector('[data-pfs-openprofile-import]');
  if (!box || box.dataset.pfsBound) return;
  const input = box.querySelector('[data-pfs-openprofile-url]');
  const button = box.querySelector('[data-pfs-openprofile-button]');
  const status = box.querySelector('[data-pfs-openprofile-status]');
  if (!input || !button || !status) return;
  box.dataset.pfsBound = '1';
  input.addEventListener('input', () => {
    button.disabled = !input.value.trim();
  });
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Fetching…';
    status.textContent = '';
    status.setAttribute('role', 'status');
    try {
      const profileUrl = new URL(input.value.trim());
      if (profileUrl.protocol !== 'https:') throw new Error('Use an HTTPS OpenProfile URL.');
      const body = await account.getOpenProfile(profileUrl.href);
      let count = 0;
      for (const [name, value] of Object.entries(body.profile || {})) {
        if (typeof value !== 'string' || !value.trim()) continue;
        const field = form.elements.namedItem(name);
        if (!(field instanceof HTMLInputElement)) continue;
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        count++;
      }
      if (!count) throw new Error('No contact details were found in that OpenProfile.md.');
      status.textContent = 'Fetched. Review or edit the fields before saving.';
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Could not fetch that OpenProfile.md.';
      status.setAttribute('role', 'alert');
    } finally {
      button.textContent = 'Fetch and prefill';
      button.disabled = !input.value.trim();
    }
  });
}

/** Where a CoinPay sign-in lands: back on the CLI consent page if that sent us, else home. */
const afterCoinpay = () =>
  location.pathname === '/oauth/authorize' || location.pathname === '/link'
    ? location.pathname + location.search
    : '/home';

const COINPAY_LINK_SAYS = {
  linked: 'CoinPay connected: you can sign in with it now',
  taken: 'That CoinPay account is already connected to another hdtilt account',
  conflict: 'This account is already connected to a different CoinPay account',
  denied: 'CoinPay was not connected',
  failed: 'Could not connect CoinPay; try again',
};

/** The Connect / Disconnect CoinPay row on the account sheet. */
function coinpayRow(sh) {
  const box = sh.querySelector('#cp-row');
  if (!box) return;
  account
    .coinpayStatus()
    .then((s) => {
      box.innerHTML = s.linked
        ? `<p class="sub">Connected: you can sign in with CoinPay.${s.coinpayOnly ? ' It is how you sign in to this account, so it stays connected.' : ''}</p>${s.coinpayOnly ? '' : '<div class="actions"><button class="btn" id="cp-off">Disconnect CoinPay</button></div>'}`
        : '<p class="sub">Sign in to hdtilt with your CoinPay account, on any screen.</p><div class="actions"><button class="btn" id="cp-on">Connect CoinPay</button></div>';
      box
        .querySelector('#cp-on')
        ?.addEventListener('click', (e) =>
          busy(e.target, 'Opening CoinPay…', () => account.connectCoinpay()).catch(
            (x) => ($('cp-err').textContent = x.message),
          ),
        );
      box.querySelector('#cp-off')?.addEventListener('click', (e) =>
        busy(e.target, 'Disconnecting…', () => account.disconnectCoinpay())
          .then(() => (toast('CoinPay disconnected'), coinpayRow(sh)))
          .catch((x) => ($('cp-err').textContent = x.message)),
      );
    })
    .catch(() => (box.innerHTML = ''));
}

/** Sign in, create an account, or (signed in) the account itself. `after` runs after sign-in. */
function openAccount({ tab = 'in', after = null, note = '' } = {}) {
  const u = account.current();
  if (u) {
    const sh = sheet(
      'account',
      `<h1><img src="/icon.svg" alt="">${esc(u.username || 'Account')}</h1>
      <p class="sub">${esc(u.email || 'Signed in with CoinPay')}</p>
      <p class="sub">Your playlists, favorites and recent channels are stored in your account, so they are there wherever you sign in, including <code>hdtilt tui</code> after <code>hdtilt login</code>.</p>
      <p class="sub saved" id="saved"></p>
      <div class="actions"><button class="btn primary" id="a-pl">Playlists</button><button class="btn" id="a-out">Sign out</button><button class="btn" id="a-close">Close</button></div>
      <div class="err" id="a-err"></div>
      <details id="vault"><summary>Key vault (advanced)</summary>
      <p class="sub">Your playlists are encrypted on our server and open whenever you sign in. A key vault locks them with a passphrase only you know instead: then nothing can be read or saved until you unlock it, and our server forgets the key on every restart. ${esc(account.LOST_PASSPHRASE)}</p>
      <div id="v-state" class="sub">Checking…</div>
      <form id="vf"><input class="field" type="password" name="pass" autocomplete="current-password" placeholder="Passphrase (10+ characters)">
      <label class="sub"><input type="checkbox" name="recovery"> That is my recovery key</label>
      <select class="field" name="ttl"><option value="1h">Stay unlocked 1 hour</option><option value="8h" selected>8 hours</option><option value="1d">1 day</option><option value="7d">7 days</option></select>
      <div class="actions"><button class="btn primary" type="submit" id="v-go">Unlock</button><button class="btn" type="button" id="v-lock">Lock now</button></div>
      <div class="err" id="v-err"></div></form></details>
      ${api.serverInfo.coinpay ? '<h2>CoinPay</h2><div id="cp-row" class="sub">Checking…</div><div class="err" id="cp-err"></div>' : ''}
      <form id="pf">${profileFields({}, true)}<div class="err" id="p-err"></div>
      <div class="actions"><button class="btn" type="submit">Save profile</button></div></form>`,
    );
    coinpayRow(sh);
    const pf = sh.querySelector('#pf');
    bindOpenProfileImporter(pf);
    account
      .getProfile()
      .then(({ profile }) => {
        for (const n of PROFILE_FIELDS) if (profile?.[n]) pf.elements[n].value = profile[n];
      })
      .catch(() => {});
    pf.onsubmit = (e) => {
      e.preventDefault();
      $('p-err').textContent = '';
      busy(e.submitter, 'Saving…', () => account.saveProfile(profileValues(pf)))
        .then(() => toast('Profile saved'))
        .catch((x) => ($('p-err').textContent = x.message));
    };
    const vf = sh.querySelector('#vf');
    const vaultState = () =>
      account
        .vaultStatus()
        .then((v) => {
          vf.dataset.exists = v.exists ? '1' : '';
          if (v.exists) $('vault').open = true;
          $('v-go').textContent = v.exists ? 'Unlock' : 'Create vault';
          $('v-state').textContent = !v.exists
            ? 'You do not have one, and do not need one.'
            : v.unlocked
              ? `Unlocked until ${new Date(v.expiresAt).toLocaleString()}.`
              : 'Locked: unlock to read and save your playlists.';
        })
        .catch(() => ($('v-state').textContent = ''));
    vaultState();
    vf.onsubmit = (e) => {
      e.preventDefault();
      $('v-err').textContent = '';
      const pass = vf.elements.pass.value;
      const ttl = vf.elements.ttl.value;
      busy(e.submitter, 'Working…', async () => {
        if (vf.dataset.exists) await account.unlockVault(pass, { recovery: vf.elements.recovery.checked, ttl });
        else {
          const recoveryKey = await account.createVault(pass, ttl);
          // Shown once, and blocking on purpose: it is the only way back in.
          window.prompt(
            'Your recovery key. Save it now (a password manager is ideal); it is shown only once:',
            recoveryKey,
          );
          // Some browsers and TV apps suppress prompt(): keep it on screen too.
          $('v-err').textContent = `Recovery key (shown once, save it now): ${recoveryKey}`;
        }
        vf.elements.pass.value = '';
        await account.refreshLibrary().catch(() => {});
      })
        .then(() => (toast('Vault unlocked'), vaultState()))
        .catch((x) => ($('v-err').textContent = x.message));
    };
    sh.querySelector('#v-lock').onclick = (e) =>
      busy(e.target, 'Locking…', () => account.lockVault())
        .then(() => (toast('Vault locked'), vaultState()))
        .catch((x) => ($('v-err').textContent = x.message));
    paintSaved();
    sh.querySelector('#a-pl').onclick = () => go('/settings');
    sh.querySelector('#a-out').onclick = async () => {
      // Signing out forgets this device's copy, so what is not saved yet goes first.
      await account.saveLibrary().catch(() => {});
      await account.signOut();
      await forgetDevice();
      toast('Signed out');
      go(signInPath(), { replace: true });
    };
    sh.querySelector('#a-close').onclick = () => back();
    return;
  }
  const sh = sheet(
    'account',
    `<h1><img src="/icon.svg" alt="">${tab === 'up' ? 'Create account' : 'Sign in'}</h1>
    <p class="sub">${note || (signInFirst() ? (tab === 'up' ? 'Create a free account to start watching. Your playlists and favorites will follow you to every screen.' : 'Sign in to watch. Your playlists and favorites come with you.') : 'An account keeps your playlists and favorites on every screen you watch on.')}</p>
    ${
      api.serverInfo.coinpay
        ? `<a class="btn coinpay" id="a-coinpay" href="${esc(account.coinpayStartUrl(afterCoinpay()))}">${tab === 'up' ? 'Sign up with CoinPay' : 'Sign in with CoinPay'}</a><div class="or">or with ${tab === 'up' ? 'an email and password' : 'your hdtilt password'}</div>`
        : ''
    }
    <div class="tabs"><button class="${tab === 'in' ? 'on' : ''}" data-tab="in">Sign in</button><button class="${tab === 'up' ? 'on' : ''}" data-tab="up">Create account</button></div>
    <form id="af">
      ${
        tab === 'up'
          ? `<label for="a-user">Username</label><input class="field" id="a-user" autocomplete="username" autocapitalize="none" spellcheck="false" required>
             <label for="a-mail">Email</label><input class="field" id="a-mail" type="email" autocomplete="email" required>
             ${profileFields()}
             <label for="a-pass">Password (8 or more characters)</label><input class="field" id="a-pass" type="password" autocomplete="new-password" minlength="8" required>`
          : `<label for="a-login">Username or email</label><input class="field" id="a-login" autocomplete="username" autocapitalize="none" spellcheck="false" required>
             <label for="a-pass">Password</label><input class="field" id="a-pass" type="password" autocomplete="current-password" required>`
      }
      <div class="err" id="a-err"></div>
      <div class="actions"><button class="btn primary" type="submit">${tab === 'up' ? 'Create account' : 'Sign in'}</button>${signInFirst() ? '' : '<button class="btn" type="button" id="a-cancel">Cancel</button>'}</div>
    </form>
    ${tab === 'in' ? '<p class="note"><button class="linkbtn" id="a-forgot">Forgot your password?</button></p>' : '<p class="note">We email you a link to confirm the address before you can sign in.</p>'}`,
  );
  for (const b of sh.querySelectorAll('[data-tab]'))
    b.onclick = () => {
      history.replaceState(history.state, '', b.dataset.tab === 'up' ? '/account/signup' : '/account');
      openAccount({ tab: b.dataset.tab, after, note });
    };
  sh.querySelector('#a-cancel')?.addEventListener('click', () => back());
  sh.querySelector('#a-forgot')?.addEventListener('click', () => go('/account/forgot'));
  sh.querySelector('#af').onsubmit = async (e) => {
    e.preventDefault();
    const err = $('a-err');
    err.textContent = '';
    const btn = e.submitter || sh.querySelector('.primary');
    try {
      if (tab === 'up') {
        const email = $('a-mail').value.trim();
        await busy(btn, 'Creating…', () =>
          account.register($('a-user').value.trim(), email, $('a-pass').value, profileValues($('af'))),
        );
        return openCheckEmail(email);
      }
      await busy(btn, 'Signing in…', () => account.signIn($('a-login').value.trim(), $('a-pass').value));
      toast(`Signed in as ${account.current().username || account.current().email}`);
      if (after) {
        await account.refreshLibrary().catch(() => {});
        return after();
      }
      if (S.pl) {
        account.refreshLibrary().catch(() => {});
        return go(watchPath(), { replace: true });
      }
      // The library and the playlist load behind the home screen, not in front of it.
      loadInBackground();
      go('/home', { replace: true });
    } catch (x) {
      err.innerHTML = esc(x.message);
      if (x.code === 'unverified') {
        const login = $('a-login').value.trim();
        if (login.includes('@')) {
          err.insertAdjacentHTML('beforeend', ' <button class="linkbtn" id="a-resend">Send the link again</button>');
          $('a-resend').onclick = () => account.resend(login).then(() => toast('Sent. Check your inbox.'));
        }
      }
    }
  };
}

function openCheckEmail(email) {
  const sh = sheet(
    'account',
    `<h1><img src="/icon.svg" alt="">Check your email</h1>
    <p class="sub">We sent a link to <strong>${esc(email)}</strong>. Open it to confirm the address and you're signed in. It works for 24 hours.</p>
    <div class="actions"><button class="btn primary" id="c-in">I've confirmed it: sign in</button><button class="btn" id="c-again">Send it again</button></div>`,
  );
  sh.querySelector('#c-in').onclick = () => openAccount({ tab: 'in' });
  sh.querySelector('#c-again').onclick = (e) =>
    busy(e.target, 'Sending…', () => account.resend(email)).then(() => toast('Sent again'));
}

function openForgot() {
  const sh = sheet(
    'account',
    `<h1><img src="/icon.svg" alt="">Forgot password</h1>
    <p class="sub">Enter your account's email and we'll send a link to choose a new password.</p>
    <form id="ff"><label for="f-mail">Email</label><input class="field" id="f-mail" type="email" autocomplete="email" required>
    <div class="err" id="f-err"></div>
    <div class="actions"><button class="btn primary" type="submit">Send link</button><button class="btn" type="button" id="f-back">Back</button></div></form>`,
  );
  sh.querySelector('#f-back').onclick = () => back();
  sh.querySelector('#ff').onsubmit = async (e) => {
    e.preventDefault();
    await busy(e.submitter, 'Sending…', () => account.forgot($('f-mail').value.trim())).catch(() => {});
    sheet(
      'account',
      `<h1><img src="/icon.svg" alt="">Check your email</h1><p class="sub">If that address has an hdtilt account, a reset link is on its way.</p><div class="actions"><button class="btn primary" id="f-ok">OK</button></div>`,
    ).querySelector('#f-ok').onclick = () => openAccount();
  };
}

function openReset(token) {
  const sh = sheet(
    'account',
    `<h1><img src="/icon.svg" alt="">Choose a new password</h1>
    <form id="rf"><label for="r-pass">New password (8 or more characters)</label><input class="field" id="r-pass" type="password" autocomplete="new-password" minlength="8" required>
    <div class="err" id="r-err"></div>
    <div class="actions"><button class="btn primary" type="submit">Save password</button></div></form>`,
  );
  sh.querySelector('#rf').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await busy(e.submitter, 'Saving…', () => account.reset(token, $('r-pass').value));
      openAccount({ note: 'Password changed. Sign in with the new one.' });
    } catch (x) {
      $('r-err').textContent = x.message;
    }
  };
}

/** The consent screen the CLI and TUI open: "let hdtilt CLI use your account?" */
async function openConsent(query) {
  if (!account.current()) {
    return openAccount({
      note: 'Sign in to connect this app to your hdtilt account.',
      after: () => openConsent(query),
    });
  }
  let info;
  try {
    info = await account.authorize(query);
  } catch (x) {
    return sheet('account', `<h1>Can't connect</h1><p class="sub">${esc(x.message)}</p>`);
  }
  const u = account.current();
  const sh = sheet(
    'account',
    `<h1><img src="/icon.svg" alt="">Connect ${esc(info.clientName)}?</h1>
    <p class="sub">It will be able to ${esc(info.about?.does || 'read and change your hdtilt playlists and favorites')} as <strong>${esc(u.username || u.email)}</strong>. ${info.about?.undo ? esc(info.about.undo) : 'You can sign it out any time with <code>hdtilt logout</code>.'}</p>
    <div class="actions"><button class="btn primary" id="o-yes">Allow</button><button class="btn" id="o-no">Deny</button></div>`,
  );
  const go = (decision) => account.authorize(query, decision).then((r) => location.assign(r.redirect));
  sh.querySelector('#o-yes').onclick = () => go('approve');
  sh.querySelector('#o-no').onclick = () => go('deny');
}

/** /link: approve the code the hdtilt TV app (Roku) is showing. */
async function openLink(prefill = '') {
  if (!account.current()) {
    return openAccount({
      note: 'Sign in to connect hdtilt on your TV to your account.',
      after: () => openLink(prefill),
    });
  }
  const u = account.current();
  const sh = sheet(
    'account',
    `<h1><img src="/icon.svg" alt="">Connect your TV</h1>
    <p class="sub">Enter the code hdtilt shows on your TV. It will be able to read your playlists and favorites as <strong>${esc(u.username || u.email)}</strong>.</p>
    <form id="l-form"><input class="field" id="l-code" name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="ABCD-EFGH" aria-label="Code from your TV" value="${esc(prefill)}" required>
    <div class="actions"><button class="btn primary" type="submit">Connect</button></div>
    <div class="err" id="l-err"></div></form>`,
  );
  const err = (m) => {
    sh.querySelector('#l-err').textContent = m;
  };
  sh.querySelector('#l-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const code = sh.querySelector('#l-code').value;
    try {
      await account.linkDevice(code);
      await account.linkDevice(code, 'approve');
      sheet(
        'account',
        '<h1><img src="/icon.svg" alt="">Your TV is connected</h1><p class="sub">Go back to the TV: hdtilt opens your playlists there in a few seconds.</p>',
      );
    } catch (x) {
      err(x.message);
    }
  };
  if (!prefill) sh.querySelector('#l-code').focus();
}

/**
 * Sign-out on a shared screen: the account keeps the library, so this device
 * forgets its copy (playlists carry provider logins) and stops playing.
 */
async function forgetDevice() {
  S.attached?.destroy();
  S.attached = null;
  $('video').pause();
  $('video').removeAttribute('src');
  for (const out of leaving.values()) clearTimeout(out.timer);
  leaving.clear();
  for (const p of S.playlists) for (const k of MARKS) await store.del(`${k}:${p.id}`);
  await store.del('playlists');
  await store.del('recentOrder');
  await account.forgetLibrary();
  for (const k of ['current', 'deletedPlaylists', 'scope']) store.prefs.write(k, null);
  Object.assign(S, {
    playlists: [],
    pl: null,
    scope: EVERY,
    live: [],
    playing: null,
    previous: null,
    favs: new Set(),
    pins: [], // favorites moved to the top, first one on top
    recent: [],
  });
  S.byId = new Map();
  S.sets.clear();
  S.trouble.clear();
  V.plId = null;
  hideChrome();
}

/** Pages reached from outside: email links, and the OAuth hops. True when one was handled. */
async function handleRoute() {
  const { pathname, search } = location;
  const q = Object.fromEntries(new URLSearchParams(search));
  const home = () => history.replaceState({ depth: 0 }, '', '/account');
  if (pathname === '/verify' && q.token) {
    home();
    try {
      const u = await account.verify(q.token);
      // The library and the playlist load while this screen is read.
      if (!S.pl) loadInBackground();
      else account.refreshLibrary().catch(() => {});
      history.replaceState({ depth: 0 }, '', '/account');
      const sh = sheet(
        'account',
        `<h1><img src="/icon.svg" alt="">Email confirmed ✓</h1>
        <p class="sub">You're signed in as <strong>${esc(u.username || u.email)}</strong>. Your playlists and favorites will now follow you to every screen you sign in on.</p>
        <div class="actions"><button class="btn primary" id="v-go">Continue</button></div>`,
      );
      sh.querySelector('#v-go').onclick = () => go(S.playing ? watchPath() : '/home', { replace: true });
    } catch (x) {
      history.replaceState({ depth: 0 }, '', '/account');
      openAccount({ note: esc(x.message) });
    }
    return true;
  }
  if (pathname === '/reset' && q.token) {
    home();
    openReset(q.token);
    return true;
  }
  if (pathname === '/oauth/authorize') {
    home();
    await openConsent(q);
    return true;
  }
  if (pathname === '/link') {
    home();
    await openLink(q.code || '');
    return true;
  }
  // Back from Sign in with CoinPay: a single-use code becomes this browser's session.
  if (pathname === '/oauth/coinpay') {
    home();
    if (!q.code) {
      openAccount({
        note: esc(
          {
            state: 'That CoinPay sign-in had expired or was started in another browser. Try again.',
            denied: 'CoinPay sign-in was cancelled.',
            unavailable: 'Sign in with CoinPay is not set up on this server.',
          }[q.error] || 'CoinPay sign-in did not work. Try again, or use your password.',
        ),
      });
      return true;
    }
    try {
      const r = await account.finishCoinpay(q.code);
      toast(`Signed in as ${r.user.username || r.user.email}`);
      if (!S.pl) loadInBackground();
      else account.refreshLibrary().catch(() => {});
      const next = r.next?.startsWith('/') && !r.next.startsWith('//') ? r.next : '/home';
      history.replaceState({ depth: 0 }, '', next);
      if (next.startsWith('/oauth/authorize'))
        await openConsent(Object.fromEntries(new URL(next, location.origin).searchParams));
      else if (next.startsWith('/link')) await openLink(new URL(next, location.origin).searchParams.get('code') || '');
      else render(next);
    } catch (x) {
      openAccount({ note: esc(x.message) });
    }
    return true;
  }
  if (pathname === '/oauth/cli') {
    home();
    sheet(
      'account',
      q.code
        ? `<h1><img src="/icon.svg" alt="">Paste this into your terminal</h1><p class="sub">hdtilt is waiting for this code to finish signing in.</p><div class="code">${esc(q.code)}</div>`
        : `<h1>Sign-in cancelled</h1><p class="sub">${esc(q.error || 'Nothing to paste.')}</p>`,
    );
    return true;
  }
  return false;
}

/** What the account stores, gathered from this device's copy. */
async function collectLibrary() {
  // A file not in the account stays here until its owner stores it, and the
  // CLI's own list is not ours to send.
  const playlists = S.playlists.filter((p) => p.source.type !== 'saved' && p.source.type !== 'text');
  const lib = { favorites: {}, pins: {}, recent: {} };
  for (const p of playlists) {
    lib.favorites[p.id] = await store.get(`fav:${p.id}`, []);
    lib.pins[p.id] = await store.get(`pin:${p.id}`, []);
    lib.recent[p.id] = (await store.get(`recent:${p.id}`, [])).slice(0, 40);
  }
  return {
    playlists: playlists.map(({ id, name, source }) => ({ id, name, source })),
    ...lib,
    deleted: store.prefs.read('deletedPlaylists', null) || [],
  };
}

/** Fold the account's copy into this device's (`base`: the account's copy as last seen here). */
async function mergeLibrary(remote, base) {
  const before = S.playlists;
  const at = markEdits;
  const mine = await collectLibrary();
  // Something was changed here while that was being gathered: start over.
  if (before !== S.playlists || at !== markEdits) return mergeLibrary(remote, base);
  const merged = account.mergeLibraries(mine, remote, base);
  store.prefs.write('deletedPlaylists', merged.deleted);
  const kept = new Set(merged.playlists.map((p) => p.id));
  const local = before.filter((p) => p.source.type === 'saved' || p.source.type === 'text');
  const gone = before.filter((p) => !kept.has(p.id) && !local.includes(p));
  S.playlists = [
    ...merged.playlists.map((p) => {
      const old = before.find((x) => x.id === p.id);
      // The same object while nothing changed: loads under way hold on to it.
      return old && old.name === p.name && JSON.stringify(old.source) === JSON.stringify(p.source) ? old : p;
    }),
    ...local,
  ];
  // Issued together, so that a star pressed from here on is written after them.
  const writes = [savePlaylists()];
  for (const [key, kind] of Object.entries({ favorites: 'fav', pins: 'pin', recent: 'recent' }))
    for (const [id, list] of Object.entries(merged[key])) writes.push(store.set(`${kind}:${id}`, list));
  await Promise.all(writes);
  for (const p of gone) await dropPlaylist(p.id);
  for (const p of S.playlists) {
    const old = before.find((x) => x.id === p.id);
    if (!old || old === p) continue;
    if (S.pl?.id === p.id) S.pl = p;
    if (JSON.stringify(old.source) === JSON.stringify(p.source)) continue;
    // Another address or login: what was loaded from the old one is stale.
    await store.del(`ch:${p.id}`);
    S.sets.delete(p.id);
    S.trouble.delete(p.id);
  }
  if (!S.pl) return;
  await loadMarks();
  listsChanged();
  loadOthers();
}

// The account may have changed on another device: look when this one comes
// back into view, and every minute while it is.
const lookAgain = () =>
  document.visibilityState === 'visible' && account.current() && account.refreshLibrary().catch(() => {});
document.addEventListener('visibilitychange', lookAgain);
addEventListener('online', lookAgain);
setInterval(lookAgain, 60_000);

/* ---------------------------------------------------------------- routes */
// Every view has an address. Going somewhere pushes one, Back (browser or
// remote) pops one, and an address opened cold renders that view.
//
//   /  /watch/:channel        the picture
//   /channels[/:group][?q=]   channel list, filtered  /favorites  /recent  (/search redirects)
//   /guide                    TV guide
//   /settings  /settings/add  /settings/edit/:id  playlists
//   /account  /account/signup  /account/forgot
//   /verify  /reset  /oauth/authorize  /oauth/cli  /link   (reached from outside)

let depth = history.state?.depth || 0;

const watchPath = () => (S.playing ? `/watch/${encodeURIComponent(S.playing.id)}` : '/');
function listPath() {
  const q = S.query ? `?q=${encodeURIComponent(S.query)}` : '';
  if (S.group === FAV) return `/favorites${q}`;
  if (S.group === RECENT) return `/recent${q}`;
  if (S.group === ALL) return `/channels${q}`;
  return `/channels/${encodeURIComponent(S.group)}${q}`;
}

/** The list opens where the playing channel is: the last group if it has it, else everything. */
function listPathForPlaying() {
  const has =
    S.group === FAV ? S.favs.has(S.playing?.id) : S.group === RECENT || S.group === ALL || S.group === S.playing?.group;
  if (!has) S.group = ALL;
  S.query = '';
  return listPath();
}

function push(path) {
  if (location.pathname + location.search === path) return;
  // fromTv: this view was opened over the picture, so stepping back from it IS closing.
  history.pushState({ depth: ++depth, fromTv: S.mode === 'tv' }, '', path);
}

/** ✕: back to the picture, whatever view chain led here. */
function closeToPicture() {
  if (history.state?.fromTv && (history.state?.depth || 0) > 0) return history.back();
  go(S.pl ? watchPath() : '/settings/add');
}

function go(path, { replace = false } = {}) {
  if (replace) history.replaceState({ depth }, '', path);
  else push(path);
  render(path);
}

/** Back one view; from a page opened cold, back to the picture rather than off the site. */
function back() {
  if ((history.state?.depth || 0) > 0) history.back();
  else go(S.pl ? watchPath() : '/settings/add', { replace: true });
}
const goBack = back;

addEventListener('popstate', (e) => {
  depth = e.state?.depth || 0;
  render(location.pathname + location.search);
});

/** hdtilt.com needs an account before anything else; a local install has none. */
const signInFirst = () => api.serverInfo.public && api.serverInfo.accounts && !account.current();
const signInPath = () => (store.prefs.read('hadAccount', false) ? '/account' : '/account/signup');

function render(full) {
  const u = new URL(full, location.origin);
  const [view, arg] = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (signInFirst() && view !== 'account') return go(signInPath(), { replace: true });
  const needsPlaylist = ['watch', 'channels', 'favorites', 'recent', 'search', 'guide', 'vod', undefined].includes(
    view,
  );
  // Channels still on their way: the home screen says so, a list would look empty.
  if (needsPlaylist && HOME.loading) return go('/home', { replace: true });
  if (needsPlaylist && !S.pl) return go('/settings/add', { replace: true });
  switch (view) {
    case undefined:
    case 'watch':
      if (!S.playing) return go('/home', { replace: true });
      closeAll();
      if (S.playing) history.replaceState(history.state, '', watchPath());
      return;
    case 'channels':
      S.group = arg && S.live.some((c) => c.group === arg) ? arg : ALL;
      S.query = u.searchParams.get('q') || '';
      return openList();
    case 'favorites':
      S.group = FAV;
      S.query = u.searchParams.get('q') || '';
      return openList();
    case 'recent':
      S.group = RECENT;
      S.query = u.searchParams.get('q') || '';
      return openList();
    case 'search': {
      // Search became the filter on Live TV; old links still land there.
      const q = u.searchParams.get('q');
      return go(q ? `/channels?q=${encodeURIComponent(q)}` : '/channels', { replace: true });
    }
    case 'home':
      return openHome();
    case 'movies':
    case 'shows':
      return go(`/vod/${view}`, { replace: true });
    case 'vod': {
      const third = u.pathname.split('/').filter(Boolean).map(decodeURIComponent)[2];
      return openVod({ seg: arg, arg: third, q: u.searchParams.get('q') || '' });
    }
    case 'guide':
      G.q = u.searchParams.get('q') || '';
      // ?only=favorites, else what was chosen last time, else what the list was showing.
      G.favs = u.searchParams.has('only')
        ? u.searchParams.get('only') === 'favorites'
        : store.prefs.read('guideFavs', false) || (S.mode === 'list' && S.group === FAV);
      return openGuide();
    case 'settings':
      if (arg === 'add') return openSetup(!S.playlists.length);
      if (arg === 'edit') {
        const id = u.pathname.split('/').filter(Boolean).map(decodeURIComponent)[2];
        const pl = S.playlists.find((p) => p.id === id && p.source.type !== 'saved');
        return pl ? openSetup(false, pl) : go('/settings', { replace: true });
      }
      account.refreshLibrary().catch(() => {});
      return openSettings();
    case 'account': {
      const said = COINPAY_LINK_SAYS[u.searchParams.get('coinpay')];
      if (said) {
        toast(said);
        history.replaceState(history.state, '', '/account');
      }
      if (arg === 'signup') return openAccount({ tab: 'up' });
      if (arg === 'forgot') return openForgot();
      return openAccount();
    }
    default:
      return go(S.pl ? watchPath() : '/', { replace: true });
  }
}

/* --------------------------------------------------------------- chrome */

function closeAll() {
  if (S.mode === 'guide') document.getElementById('app').prepend($('video'));
  $('list').hidden = true;
  $('vod').hidden = true;
  $('guide').hidden = true;
  $('guide-info').innerHTML = '';
  $('sheet').hidden = true;
  S.mode = 'tv';
  navFocus = -1;
  syncNav();
}

/* ------------------------------------------------------------ global nav */

let navPinned = false; // shown over the picture until the chrome hides
let navFocus = -1; // index of the remote-focused nav button, -1 for none
const navButtons = () => [...$('nav').querySelectorAll('.nav-items button:not([hidden])')];

/** Which nav entry the screen in front of you is. */
function navCurrent() {
  if (S.mode === 'guide') return 'guide';
  if (S.mode === 'vod') return 'vod';
  if (S.mode === 'sheet') return $('sheet').dataset.screen || '';
  if (S.mode === 'list') return S.group === FAV ? 'favs' : S.group === RECENT ? 'recent' : 'live';
  return 'live';
}

// CrawlProof ad unit in the top-of-sheet ad dock (index.html): one low-profile
// text_link line, only on the Settings sheet, never on the home/setup screen.
// The page ships with an empty dock (no ad element in the homepage HTML); the
// first Settings sheet creates the unit and asks ad.js to fill it, once. Bounded retry
// while ad.js is still loading, so a blocker never leaves a timer running.
const AD_SLOT = 'c6fbcad1-a0a7-4bb1-b1af-5eb804047286';
let adMounted = false;
function mountAd() {
  const dock = document.querySelector('.ad-dock');
  if (adMounted || !dock) return;
  adMounted = true;
  const el = document.createElement('aside');
  el.id = 'cp-ad';
  el.className = 'cp-ad';
  el.setAttribute('data-cp-ad', '');
  el.dataset.format = 'text_link';
  el.dataset.slot = AD_SLOT;
  dock.append(el);
  let tries = 0;
  const scan = () => {
    if (window.crawlproofAds?.scan) window.crawlproofAds.scan();
    else if (++tries < 40) setTimeout(scan, 250);
  };
  scan();
}

function syncNav() {
  if (S.mode === 'sheet' && $('sheet').dataset.ad) mountAd();
  // Over any other view, the channel banner is clutter.
  if (S.mode !== 'tv') $('banner').hidden = true;
  const on = S.mode !== 'tv' || navPinned || navFocus >= 0;
  $('nav').hidden = !on;
  document.body.classList.toggle('nav-on', on);
  const cur = navCurrent();
  navButtons().forEach((b, i) => {
    b.classList.toggle('active', b.dataset.act === cur);
    b.classList.toggle('focus', i === navFocus);
  });
  navButtons()[navFocus]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function showNav() {
  if (!S.pl && S.mode === 'tv') return;
  navPinned = true;
  syncNav();
  if (S.mode === 'tv') showBanner();
}

/** Hand the remote to the nav, on the entry for the current screen. */
function focusNav() {
  const i = navButtons().findIndex((b) => b.dataset.act === navCurrent());
  navFocus = Math.max(0, i);
  clearTimeout(bannerTimer);
  syncNav();
}

function navAct(act) {
  navFocus = -1;
  const to = {
    // Live TV is always every channel; the groups are one press away inside it.
    live: S.mode === 'list' && S.group === ALL && !S.query ? null : '/channels',
    // Back to the category it was on, out of a show if one is open.
    vod: S.mode === 'vod' && !V.show ? null : V.cat && V.plId === S.pl?.id ? vodListPath() : '/vod',
    guide: '/guide',
    favs: '/favorites',
    recent: '/recent',
    account: '/account',
    settings: '/settings',
  }[act];
  if (to) go(to);
  else syncNav();
}

// A click on the dimmed picture around a sheet closes it, unless the sheet is
// the only place to be (signing in on hdtilt.com, or the first playlist).
$('sheet').addEventListener('click', (e) => {
  if (e.target !== $('sheet') || !S.pl || signInFirst() || onHome()) return;
  closeToPicture();
});

$('nav').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) navAct(b.dataset.act);
});

function updateNavAccount() {
  // Signed out on hdtilt.com, the account is the only place to go.
  document.body.classList.toggle('gated', Boolean(signInFirst()));
  const b = $('nav-account');
  b.hidden = !api.serverInfo.accounts;
  const u = account.current();
  b.textContent = u ? `● ${u.username || u.email}` : 'Sign in';
  syncNav();
}

let toastTimer = 0;
function toast(text) {
  let t = document.querySelector('.toast');
  if (!t) {
    t = el('div', 'toast');
    $('app').append(t);
  }
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

let lastTap = 0;
$('video').addEventListener('click', () => {
  if (subs.isOpen()) return subs.close();
  // The picture is behind everything: clicking it means "just the picture".
  if (S.mode !== 'tv') return closeToPicture();
  const now = Date.now();
  if (now - lastTap < 300) toggleFullscreen();
  lastTap = now;
  $('nav').hidden ? showNav() : hideChrome();
});
let moveTimer = 0;
// A real mouse only: a tap on a phone also fires a synthetic mousemove, which
// showed the nav a moment before the tap's click hid it again.
addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse' || S.mode !== 'tv' || isTv) return;
  if ($('nav').hidden) showNav();
  clearTimeout(moveTimer);
  moveTimer = setTimeout(hideChrome, 3500);
});

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}

function tick() {
  $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (S.mode === 'list') renderChannels();
  if (S.mode === 'guide') renderGuide();
}

/* ------------------------------------------------------------------ keys */

// Remote controls send these on the platforms that do not map to Escape.
const BACK_CODES = new Set([461, 10009, 8]); // webOS, Tizen, Backspace
let digits = '';
let digitTimer = 0;

function numberKey(d) {
  digits = (digits + d).slice(-4);
  const box = $('numentry');
  box.textContent = digits;
  box.hidden = false;
  clearTimeout(digitTimer);
  digitTimer = setTimeout(() => {
    const n = Number(digits);
    digits = '';
    box.hidden = true;
    // Two providers can number their channels alike: the one being watched goes first.
    const mine = S.live.filter((c) => c.pl === S.playing?.pl);
    const ch = mine.find((c) => c.chno === n) || S.live.find((c) => c.chno === n) || S.live[n - 1];
    if (ch) play(ch);
  }, 1300);
}

addEventListener('keydown', (e) => {
  if (subs.key(e)) return;
  if (navFocus >= 0 && !(e.target instanceof HTMLInputElement)) {
    const n = navButtons().length;
    const k = e.key;
    if (k === 'ArrowRight') navFocus = (navFocus + 1) % n;
    else if (k === 'ArrowLeft') navFocus = (navFocus - 1 + n) % n;
    else if (k === 'Enter' || k === ' ') return (e.preventDefault(), navAct(navButtons()[navFocus].dataset.act));
    else if (k === 'ArrowDown' || k === 'Escape' || k === 'GoBack' || BACK_CODES.has(e.keyCode)) {
      navFocus = -1;
      if (S.mode === 'tv') hideChrome();
    } else return;
    e.preventDefault();
    return syncNav();
  }
  if (S.mode === 'sheet') {
    if ($('sheet').dataset.screen === 'home' && homeKey(e)) return;
    if (sheetKey(e)) return;
    if (e.key === 'ArrowUp' && !(e.target instanceof HTMLInputElement) && e.target.closest?.('.card') == null)
      return focusNav();
    if (e.key === 'Escape' || e.key === 'GoBack' || BACK_CODES.has(e.keyCode)) {
      if (!(e.target instanceof HTMLInputElement) || e.key === 'Escape') goBack();
    }
    return;
  }
  if (e.target.closest?.('.pl-pick')) return pickerKey(e);
  const typing = e.target instanceof HTMLInputElement;
  const k = e.key;
  const back = k === 'Escape' || k === 'GoBack' || k === 'BrowserBack' || (BACK_CODES.has(e.keyCode) && !typing);

  // The guide's Favorites switch, one Up above the first row. OK is the
  // button's own click; the arrows lead on to the filter, the nav or the grid.
  if (S.mode === 'guide' && e.target.id === 'gfav') {
    if (k === 'Enter' || k === ' ') return;
    if (k === 'ArrowDown' || back) e.target.blur();
    else if (k === 'ArrowRight') $('gq').focus();
    else if (k === 'ArrowUp') {
      e.target.blur();
      aboveFilter();
    } else return;
    e.preventDefault();
    return;
  }
  if (typing && e.target.id === 'gq') {
    if (k === 'ArrowDown' || k === 'Enter') {
      e.target.blur();
      e.preventDefault();
    } else if (k === 'ArrowUp') {
      e.target.blur();
      aboveFilter();
      e.preventDefault();
    } else if (k === 'ArrowLeft' && e.target.selectionStart === 0 && e.target.selectionEnd === 0) {
      $('gfav').focus();
      e.preventDefault();
    } else if (back) {
      e.target.blur();
      if (G.q) {
        e.target.value = '';
        e.target.dispatchEvent(new Event('input'));
      }
      e.preventDefault();
    }
    return;
  }
  if (typing && e.target.id === 'vq') {
    if (k === 'ArrowDown' || k === 'Enter') {
      e.target.blur();
      V.pane = 'items';
      renderVodItems(true);
      e.preventDefault();
    } else if (k === 'ArrowUp') {
      e.target.blur();
      aboveFilter();
      e.preventDefault();
    } else if (back) {
      // Esc clears the box; a second Esc leaves the screen.
      e.target.blur();
      if (V.q) {
        e.target.value = '';
        e.target.dispatchEvent(new Event('input'));
      }
      e.preventDefault();
    }
    return;
  }
  if (typing) {
    if (k === 'ArrowDown' || k === 'Enter') {
      e.target.blur();
      S.pane = 'channels';
      renderChannels(true);
      e.preventDefault();
    } else if (k === 'ArrowUp') {
      e.target.blur();
      aboveFilter();
      e.preventDefault();
    } else if (back) {
      // Esc in the filter clears it; a second Esc leaves the list.
      e.target.blur();
      if (S.query) {
        S.query = '';
        e.target.value = '';
        history.replaceState(history.state, '', listPath());
        setView();
        updateCount();
        renderChannels(true);
      }
    }
    return;
  }

  // A film over the picture: no channels to zap, so the arrows seek
  // (TiviMate's ◀ 10s / ▶ 30s) and OK goes back to where it was picked.
  if (S.mode === 'tv' && S.vod) {
    let handled = true;
    if (k === 'ArrowLeft' || k === 'MediaRewind') vodSeek(vodTime() - 10);
    else if (k === 'ArrowRight' || k === 'MediaFastForward') vodSeek(vodTime() + 30);
    else if (k === 'ArrowUp' || k === 'ArrowDown' || k === 'i' || k === 'Info') showBanner();
    else if (k === 'Enter' || k === '/')
      go(V.show && V.plId === S.pl?.id ? vod.vodPath() : V.cat ? vodListPath() : '/vod');
    else if ((k === 'c' || k === 'Subtitle') && api.serverInfo.subtitles) {
      showBanner(false);
      subs.open();
    } else if (k === 'n' || k === 'MediaTrackNext') {
      const next = vod.nextEpisode(S.vod.show, S.vod.item);
      if (next) playVod(next, { start: 0, show: S.vod.show });
    } else if (k === 'f' || k === 'ColorF1Green' || /^\d$/.test(k)) handled = true;
    else handled = false;
    if (handled) {
      if (k.startsWith('Arrow') || k.startsWith('Media')) showBanner();
      e.preventDefault();
      return;
    }
  }

  if (S.mode === 'tv') {
    if (k === 'ArrowUp' || k === 'ChannelUp' || k === 'PageUp') zap(-1);
    else if (k === 'ArrowDown' || k === 'ChannelDown' || k === 'PageDown') zap(1);
    else if (k === 'Enter') go(listPathForPlaying());
    else if (k === ' ' || k === 'k' || k === 'MediaPlayPause') {
      togglePlay();
      showBanner();
    } else if (k === 'MediaPlay')
      $('video')
        .play()
        .catch(() => {});
    else if (k === 'MediaPause') $('video').pause();
    else if (k === '+' || k === '=' || k === 'AudioVolumeUp') {
      setVolume($('video').volume + 0.1);
      showBanner();
    } else if (k === '-' || k === 'AudioVolumeDown') {
      setVolume($('video').volume - 0.1);
      showBanner();
    } else if (k === 'ArrowLeft') {
      push(listPathForPlaying());
      openList({ groups: true });
    } else if (k === 'ArrowRight' || k === 'i' || k === 'Info') showBanner();
    else if (k === 'g' || k === 'Guide' || k === 'ColorF2Yellow') go('/guide');
    else if (k === 'f' || k === 'ColorF1Green') toggleFav(S.playing);
    else if (k === '/') {
      go(listPathForPlaying());
      $('q')?.focus();
    } else if (k === 's' || k === 'Settings') go('/settings');
    else if (k === 'm' || k === 'AudioVolumeMute') {
      autoMuted = false;
      $('video').muted = !$('video').muted;
      showBanner();
    } else if (/^\d$/.test(k)) numberKey(k);
    else if (k === 'Backspace' || k === 'Last') play(S.previous);
    else if (back || k === 'ContextMenu' || k === 'Menu') {
      // Back over the picture is the menu: the nav, ready for the remote.
      showNav();
      focusNav();
    } else return;
    e.preventDefault();
    return;
  }

  if (S.mode === 'list') {
    const atTop = S.pane === 'groups' ? S.groupFocus === 0 : S.focus === 0 || !S.view.length;
    // Above the first channel is the filter (a remote has no / key), above that the nav.
    if (k === 'ArrowUp' && atTop && S.pane === 'channels') $('q')?.focus();
    else if (k === 'ArrowUp' && atTop) focusNav();
    else if (k === 'ArrowUp') moveFocus(-1);
    else if (k === 'ArrowDown') moveFocus(1);
    else if (k === 'PageUp' || k === 'ChannelUp') moveFocus(-8);
    else if (k === 'PageDown' || k === 'ChannelDown') moveFocus(8);
    else if (k === 'ArrowLeft') {
      S.pane = 'groups';
      $('list').classList.add('groups-open');
      renderGroups();
      renderChannels();
    } else if (k === 'ArrowRight') {
      if (S.pane === 'groups') pickGroup(S.groupFocus);
      else go('/guide');
    } else if (k === 'Enter' || k === ' ') {
      if (S.pane === 'groups') pickGroup(S.groupFocus);
      else {
        const ch = S.view[S.focus];
        if (ch?.id === S.playing?.id && !S.catchup) goBack();
        else play(ch);
      }
    } else if (k === 'f' || k === 'ColorF1Green') toggleFav(S.view[S.focus]);
    else if ((k === 't' || k === 'ColorF2Yellow') && S.group === FAV && S.pane === 'channels')
      togglePin(S.view[S.focus]);
    else if (k === 'g' || k === 'Guide') go('/guide');
    else if (k === '/') $('q')?.focus();
    else if (/^\d$/.test(k)) numberKey(k);
    else if (back) {
      if (S.pane === 'groups') {
        S.pane = 'channels';
        $('list').classList.remove('groups-open');
        renderGroups();
        renderChannels();
      } else goBack();
    } else return;
    e.preventDefault();
    return;
  }

  if (S.mode === 'vod') {
    const rail = V.pane === 'rail';
    const atTop = rail ? V.railFocus === 0 : V.focus === 0 || !V.view.length;
    // Above the first title is the filter (a remote has no / key), above that the nav.
    if (k === 'ArrowUp' && atTop && !rail) $('vq')?.focus();
    else if (k === 'ArrowUp' && atTop) focusNav();
    else if (k === 'ArrowUp') vodMove(-1);
    else if (k === 'ArrowDown') vodMove(1);
    else if (k === 'PageUp' || k === 'ChannelUp') vodMove(-8);
    else if (k === 'PageDown' || k === 'ChannelDown') vodMove(8);
    else if (k === 'ArrowLeft' && !rail) {
      if (V.show) goBack();
      else {
        V.pane = 'rail';
        renderVod();
      }
    } else if ((k === 'ArrowRight' || k === 'Enter' || k === ' ') && rail) pickVodRail(V.railFocus);
    else if (k === 'Enter' || k === ' ') openVodItem(V.view[V.focus]);
    else if (k === '/') $('vq')?.focus();
    else if (back) {
      if (rail) {
        V.pane = 'items';
        renderVod();
      } else goBack();
    } else return;
    e.preventDefault();
    return;
  }

  if (S.mode === 'guide') {
    if (k === 'ArrowUp' && G.row === 0) $('gfav').focus();
    else if (k === 'ArrowUp') guideMove(-1, 0);
    else if (k === 'ArrowDown') guideMove(1, 0);
    else if (k === 'PageUp' || k === 'ChannelUp') guideMove(-8, 0);
    else if (k === 'PageDown' || k === 'ChannelDown') guideMove(8, 0);
    else if (k === 'ArrowLeft') guideMove(0, -1);
    else if (k === 'ArrowRight') guideMove(0, 1);
    else if (k === 'Enter' || k === ' ') guideOk();
    else if (k === 'f') toggleFav(G.list[G.row]);
    else if (k === '/') $('gq').focus();
    else if (back || k === 'g') goBack();
    else return;
    e.preventDefault();
  }
});

addEventListener('resize', () => {
  if (S.mode === 'list') renderChannels();
  if (S.mode === 'vod') renderVodItems();
  if (S.mode === 'guide') renderGuide();
});

// For tests and the curious: the whole app state, read-only by convention.
/* ---------------------------------------------------------- page buttons */
// Silk on a Fire TV drives the page with a pointer, and that pointer cannot
// scroll a list inside the page (the page itself never scrolls), so a long
// list could only be reached by filtering. Big ▲ ▼ buttons page through
// every list instead. On by default on a TV browser; ?pager=on|off overrides
// that on any device, and is remembered.

{
  const asked = new URLSearchParams(location.search).get('pager');
  if (asked === 'on' || asked === 'off') store.prefs.write('pager', asked);
}
const pagerOn = store.prefs.read('pager', isTv ? 'on' : 'off') === 'on';
document.body.classList.toggle('pager-on', pagerOn);

const PAGER_HTML =
  '<button type="button" data-page="-1" tabindex="-1" aria-label="Page up">▲</button>' +
  '<button type="button" data-page="1" tabindex="-1" aria-label="Page down">▼</button>';

function pager(cls, onPage) {
  const p = el('div', `pager ${cls}`, PAGER_HTML);
  p.addEventListener('click', (e) => {
    const b = e.target.closest('[data-page]');
    if (!b) return;
    e.stopPropagation();
    onPage(Number(b.dataset.page));
  });
  return p;
}

/** A list of rows: scroll one screen, and the remote's focus lands on the first row in view. */
function pageList(box, dir, setFocus) {
  const rp = rowPx();
  const rows = Math.max(1, Math.floor(box.clientHeight / rp) - 1);
  box.scrollTop = Math.max(0, box.scrollTop + dir * rows * rp);
  setFocus(Math.ceil(box.scrollTop / rp));
}

/** A rail of groups or categories (re-rendered often, so it gets a fresh pair each time). */
function railPager(rail) {
  if (!pagerOn) return;
  rail.append(pager('rail-pager', (dir) => rail.scrollBy({ top: dir * rail.clientHeight * 0.8 })));
}

if (pagerOn) {
  $('list')
    .querySelector('.channels-wrap')
    .append(
      pager('rows-pager', (dir) =>
        pageList($('channels'), dir, (i) => {
          if (!S.view.length) return;
          S.pane = 'channels';
          S.focus = Math.min(S.view.length - 1, i);
          renderChannels();
        }),
      ),
    );
  $('vod')
    .querySelector('.channels-wrap')
    .append(
      pager('rows-pager', (dir) =>
        pageList($('vod-items'), dir, (i) => {
          if (!V.view.length) return;
          V.pane = 'items';
          V.focus = Math.min(V.view.length - 1, i);
          renderVodItems();
        }),
      ),
    );
  $('guide').append(
    pager('rows-pager guide-pager', (dir) => {
      // The view and the focused row move together, a screen at a time.
      const { grid, rowH } = guideDims();
      const n = Math.max(1, Math.floor(grid.clientHeight / rowH) - 2);
      const last = Math.max(0, G.list.length - 1);
      G.row = Math.min(last, Math.max(0, G.row + dir * n));
      G.top = Math.min(last, Math.max(0, G.top + dir * n));
      renderGuide();
    }),
  );
}

globalThis.hdtilt = S;
globalThis.hdtiltVod = V;
boot();
