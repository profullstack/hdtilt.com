import { describe, expect, it } from 'bun:test';

const { mergeLibraries } = await import('../src/core/library.js');
const pl = (id, name, url = id) => ({ id, name, source: { type: 'm3u', url } });

describe('library merge: first contact (no base)', () => {
  it("puts the account's order first, and only a favorite can be on top", () => {
    const merged = mergeLibraries(
      { favorites: { p: ['a', 'b', 'c'] }, pins: { p: ['c', 'gone'] } },
      { favorites: { p: ['b', 'd'] }, pins: { p: ['d', 'b'] } },
    );
    expect(merged.favorites.p).toEqual(['b', 'd', 'a', 'c']);
    expect(merged.pins.p).toEqual(['d', 'b', 'c']);
  });
  it('merges a library saved before there was a top of the list', () => {
    expect(mergeLibraries({ favorites: { p: ['a'] } }, { favorites: {} }).pins).toEqual({});
    expect(mergeLibraries({ favorites: { p: ['a'] }, pins: { p: ['a'] } }, {}).pins).toEqual({ p: ['a'] });
  });
  it('joins the playlists of both sides', () => {
    const m = mergeLibraries({ playlists: [pl('b', 'B')] }, { playlists: [pl('a', 'A')] });
    expect(m.playlists.map((p) => p.id)).toEqual(['a', 'b']);
  });
});

describe('library merge: against what this device last saw', () => {
  const base = { playlists: [pl('a', 'A'), pl('b', 'B')], favorites: { a: ['1', '2'] }, recent: { a: ['1'] } };
  it('does not bring back a favorite removed on either side', () => {
    expect(mergeLibraries(base, { ...base, favorites: { a: ['2'] } }, base).favorites.a).toEqual(['2']);
    expect(mergeLibraries({ ...base, favorites: { a: ['2'] } }, base, base).favorites.a).toEqual(['2']);
  });
  it('keeps favorites added on both sides', () => {
    const m = mergeLibraries({ favorites: { a: ['1', '2', '3'] } }, { favorites: { a: ['1', '2', '4'] } }, base);
    expect(m.favorites.a).toEqual(['1', '2', '4', '3']);
  });
  it('a device that slept through a rename does not undo it, and its own edit counts', () => {
    const renamed = { ...base, playlists: [pl('a', 'New'), pl('b', 'B')] };
    expect(mergeLibraries(base, renamed, base).playlists[0].name).toBe('New');
    const edited = { ...base, playlists: [pl('a', 'A'), pl('b', 'B', 'other')] };
    const m = mergeLibraries(edited, renamed, base);
    expect(m.playlists).toEqual([pl('a', 'New'), pl('b', 'B', 'other')]);
  });
  it('a playlist removed anywhere stays removed, with its favorites', () => {
    const m = mergeLibraries(base, { playlists: [pl('b', 'B')], deleted: ['a'] }, base);
    expect(m.playlists.map((p) => p.id)).toEqual(['b']);
    expect(m.favorites.a).toBeUndefined();
  });
  it('takes over the recents of the account when nothing was watched here', () => {
    expect(mergeLibraries(base, { ...base, recent: { a: ['9', '1'] } }, base).recent.a).toEqual(['9', '1']);
  });
});
