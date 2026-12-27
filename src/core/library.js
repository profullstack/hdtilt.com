// The account's library (playlists, favorites, pins, recents) lives on the
// server. A device holds a copy, and this folds the two together.
//
// `base` is the server's copy as this device last saw it. With it, a change can
// be told from a stale copy: a favorite removed elsewhere stays removed, and a
// device that slept through a rename does not undo it. Without it (a first
// sign-in) nothing is known to be stale, so the two are joined.

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A set of ids changed on both sides: theirs, plus what we added, minus what we removed. */
export function mergeIds(local, remote, base) {
  if (!base) return [...new Set([...remote, ...local])];
  const had = new Set(base);
  const mine = new Set(local);
  const removed = new Set(base.filter((x) => !mine.has(x)));
  return [...new Set([...remote.filter((x) => !removed.has(x)), ...local.filter((x) => !had.has(x))])];
}

export function mergeLibraries(local, remote, base = null) {
  // Deleted on any device stays deleted: a union alone would resurrect it.
  const deleted = [...new Set([...(remote.deleted || []), ...(local.deleted || [])])];
  const gone = new Set(deleted);

  // Playlists keep the account's order; ours wins only where it was edited here.
  const was = new Map((base?.playlists || []).map((p) => [p.id, p]));
  const byId = new Map((remote.playlists || []).map((p) => [p.id, p]));
  for (const p of local.playlists || []) {
    if (!byId.has(p.id) || !base || (was.has(p.id) && !same(was.get(p.id), p))) byId.set(p.id, p);
  }
  for (const id of gone) byId.delete(id);

  const ids = (key) =>
    [...new Set([...Object.keys(remote[key] || {}), ...Object.keys(local[key] || {})])].filter((id) => !gone.has(id));
  const at = (lib, key, id) => lib?.[key]?.[id];

  const favorites = {};
  for (const id of ids('favorites')) {
    favorites[id] = mergeIds(
      at(local, 'favorites', id) || [],
      at(remote, 'favorites', id) || [],
      at(base, 'favorites', id),
    );
  }
  // Moved-to-the-top favorites: the order of whoever moved one last; never one
  // that is not a favorite.
  const pins = {};
  for (const id of ids('pins')) {
    const mine = at(local, 'pins', id) || [];
    const theirs = at(remote, 'pins', id) || [];
    const before = at(base, 'pins', id);
    const favs = new Set(favorites[id] || []);
    const list = before && !same(before, mine) ? mine : before ? theirs : [...new Set([...theirs, ...mine])];
    pins[id] = list.filter((x) => favs.has(x));
  }
  const recent = {};
  for (const id of ids('recent')) {
    const mine = at(local, 'recent', id) || [];
    const theirs = at(remote, 'recent', id) || [];
    const before = at(base, 'recent', id);
    recent[id] = before && same(before, mine) ? theirs : [...new Set([...mine, ...theirs])].slice(0, 40);
  }
  return { playlists: [...byId.values()], favorites, pins, recent, deleted };
}
