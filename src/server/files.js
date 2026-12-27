// M3U files in an account.
//
// A playlist added as a file is kept here and read back at an address of its
// own, https://<site>/f/<token>.m3u, so to everything that reads a library (the
// web app, the TV apps, the CLI, the sites that connect to it) it is an
// ordinary M3U playlist. A list carries provider logins, so the address is the
// key: the token is 32 random bytes, the file is encrypted with a key made from
// it, and the database holds only the token's hash. The token itself is in the
// account's library, which is sealed.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

const zip = promisify(gzip);
const unzip = promisify(gunzip);

export const MAX_UPLOAD = 15 << 20; // as sent, usually gzipped (nginx takes 16 MB)
const MAX_TEXT = 128 << 20; // unpacked
const MAX_FILES = 20;
const MAX_TOTAL = 40 << 20; // per account, packed
/** A file no playlist points at is kept this long, in case the playlist comes back. */
export const KEEP_ORPHAN_MS = 7 * 86400_000;

const idOf = (token) => createHash('sha256').update(`hdtilt-file-id:${token}`).digest('hex');
const keyOf = (token) => createHash('sha256').update(`hdtilt-file-key:${token}`).digest();
const refuse = (message, status) => Object.assign(new Error(message), { status });

export function createFiles({ store, site }) {
  const address = new RegExp(`^${site.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/f/([\\w-]{43})\\.m3u$`);
  const tokenIn = (url) => address.exec(String(url || ''))?.[1] || null;
  return {
    /** Is this the address of a file kept here? Its token, or null. */
    tokenIn,
    async add(userId, body) {
      let text;
      try {
        const packed = body[0] === 0x1f && body[1] === 0x8b;
        text = packed ? await unzip(body, { maxOutputLength: MAX_TEXT }) : body;
      } catch {
        throw refuse('That file could not be unpacked, or it is too large', 400);
      }
      if (!text.includes('#EXTINF')) throw refuse('That does not look like an M3U playlist', 400);
      const token = randomBytes(32).toString('base64url');
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', keyOf(token), iv);
      const data = Buffer.concat([c.update(await zip(text)), c.final()]);
      const blob = Buffer.concat([iv, c.getAuthTag(), data]);
      const has = await store.fileUse(userId);
      if (has.files >= MAX_FILES || has.bytes + blob.length > MAX_TOTAL)
        throw refuse('Your account is full of playlist files. Remove one first.', 413);
      await store.putFile(idOf(token), userId, blob);
      return { url: `${site}/f/${token}.m3u` };
    },
    /** The playlist text, or null when there is none at that address. */
    async read(token) {
      const blob = await store.getFile(idOf(token));
      if (!blob) return null;
      const d = createDecipheriv('aes-256-gcm', keyOf(token), blob.subarray(0, 12));
      d.setAuthTag(blob.subarray(12, 28));
      return unzip(Buffer.concat([d.update(blob.subarray(28)), d.final()]), { maxOutputLength: MAX_TEXT });
    },
    /** After a library was written: files it no longer names go, a week later. */
    async sweep(userId, library) {
      const ids = (library?.playlists || []).map((p) => tokenIn(p?.source?.url)).filter(Boolean);
      await store.sweepFiles(userId, ids.map(idOf), KEEP_ORPHAN_MS);
    },
  };
}
