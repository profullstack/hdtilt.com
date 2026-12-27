// Accounts: a username, an email that has been proved, a password, and one
// "library" per account (playlists, favorites, recents) synced across devices.
//
// Built on @profullstack/auth-system. Password login is the point here: a TV
// has no mail client to open a magic link in and no authenticator for a
// passkey, and hdtilt lives on TVs. The email is still verified before the
// account can sign in, and it is how a forgotten password comes back.
//
// The library holds provider logins, so it is sealed under the account's own
// key vault (./vault.js): a passphrase only its owner knows. Sync works while
// they are unlocked; nothing the server holds at rest opens it. Never logged.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AuthSystem, MemoryAdapter, PostgresAdapter } from '@profullstack/auth-system';
import { createOAuthServer, memoryStore as oauthMemoryStore } from '@profullstack/auth-system/oauth2';
import { OAUTH2_SCHEMA, postgresStore as oauthPostgresStore } from '@profullstack/auth-system/oauth2/postgres';
import { createEmailer } from '@profullstack/emailer';
import {
  createProfileHandlers,
  createProfileStore,
  saveOpenProfileContact,
  saveSignupProfile,
  schemaSql,
  validateProfile,
} from '@profullstack/profile';
import jwt from 'jsonwebtoken';
import { createCoinpaySignIn, isCoinpayOnly, isPlaceholderEmail } from './coinpay.js';
import { coinpayFetch } from './coinpay-ua.js';
import { createFiles } from './files.js';
import { createDeviceFlow, TV_CLIENT_ID } from './tv.js';
import {
  dataKeyFor,
  isSealedLibrary,
  isSealRecord,
  openLibrary,
  sealLibrary,
  ttlSeconds,
  unlockStore,
  unlockWithDataKey,
  VaultLockedError,
  verifyRewrap,
} from './vault.js';

/** The CLI, TUI and stdio MCP sign in as this client (code + PKCE, loopback). */
export const CLI_CLIENT_ID = 'hdtilt-cli';
export const OAUTH_PREFIX = 'ht';

/**
 * Other apps that play a person's hdtilt channels with that person's consent.
 * All are public OAuth 2.1 clients (PKCE, no secret); a redirect must match
 * exactly, except the port of a loopback address (RFC 8252).
 */
export const PARTNER_CLIENTS = {
  // b1dz.com/terminal: a small live TV tile beside the market terminal.
  'b1dz-web': { name: 'b1dz terminal', redirectUris: ['https://b1dz.com/api/tv/callback'] },
  // `b1dz tv` in a real terminal: plays the same channels in mpv.
  'b1dz-cli': { name: 'b1dz CLI', redirectUris: ['http://127.0.0.1/callback'] },
  // The Profullstack streaming sites pull a reader's hdtilt library as their own
  // playlists, so a provider line is added once here and mirrored everywhere.
  // PUBLIC clients (code + PKCE, no secret): the redirect URI is locked to the
  // site's domain and the site exchanges the code with its PKCE verifier. They
  // read /api/library with the ht_at_ bearer; they never write it. Keep each id
  // and its /oauth/hdtilt/callback path in step with that site's Connect flow.
  'tipoffwatch-web': { name: 'TipoffWatch', redirectUris: ['https://tipoffwatch.com/oauth/hdtilt/callback'] },
  'genrewatch-web': { name: 'GenreWatch', redirectUris: ['https://genrewatch.com/oauth/hdtilt/callback'] },
  'watchnews-web': { name: 'WatchNews', redirectUris: ['https://watchnews.now/oauth/hdtilt/callback'] },
  // bittorrented.com is a Next.js app, so its callback is an /api route, not
  // /oauth like the hono siblings above.
  'bittorrented-web': { name: 'BitTorrented', redirectUris: ['https://bittorrented.com/api/hdtilt/callback'] },
};

/** What the consent screen says each client will do, and how to disconnect it. */
const CLIENT_ABOUT = {
  'b1dz-web': {
    does: 'find and play channels from your hdtilt playlists (Fox Business, Bloomberg, CNBC and the like) in the b1dz terminal',
    undo: 'Disconnect it any time from the TV panel on b1dz.com/terminal.',
  },
  'b1dz-cli': {
    does: 'find and play channels from your hdtilt playlists in the b1dz terminal app on this computer',
    undo: 'Sign it out any time with b1dz tv logout.',
  },
};

/**
 * A tagged-template `sql` over the pg pool the accounts adapter already holds,
 * so the OAuth store and the accounts share one connection pool and one driver.
 */
function sqlOver(adapter) {
  const sql = async (strings, ...values) => {
    const text = strings.reduce((acc, part, i) => acc + (i ? `$${i}` : '') + part, '');
    return (await adapter.query(text, values)).rows;
  };
  sql.unsafe = async (text) => (await adapter.query(text)).rows;
  return sql;
}

const USERNAME = /^[a-z0-9][a-z0-9_.-]{2,29}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_LIBRARY = 4 << 20; // a playlist list with logins, not the channels themselves

/** Legacy library ciphertext: base64(iv | tag | data). Migration only. */
export function sealer(keyText) {
  // A missing key still encrypts (tests, a local install) but with a key derived
  // from the JWT secret, so nothing is ever stored in the clear.
  const key = createHash('sha256').update(String(keyText)).digest();
  return {
    seal(obj) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
    },
    open(text) {
      const buf = Buffer.from(text, 'base64');
      const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
    },
  };
}

/** Where usernames and libraries live: Postgres in production, memory otherwise. */
function postgresStore(adapter) {
  let ready = null;
  const init = () =>
    (ready ??= (async () => {
      await adapter.initialize();
      await adapter.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${adapter.usersTable}_username_key
        ON ${adapter.usersTable} (lower(profile->>'username'))`);
      await adapter.query(OAUTH2_SCHEMA);
      await adapter.query(`CREATE TABLE IF NOT EXISTS hdtilt_libraries (
        user_id TEXT PRIMARY KEY,
        blob TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      // The shared profile (name, company, title, LinkedIn): @profullstack/profile's
      // own user_profiles table, keyed by the auth-system user id (text).
      await adapter.query(schemaSql({ keyType: 'text' }));
      // Key vault records (2026-10-28): the sealed data key per account, nothing
      // that opens it. See ./vault.js.
      await adapter.query(`CREATE TABLE IF NOT EXISTS hdtilt_vaults (
        user_id TEXT PRIMARY KEY,
        seal JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      // Sign in with CoinPay (2026-10-29): one row per CoinPay sub, one sub per
      // account. The email is CoinPay's unverified contact address, never a login.
      await adapter.query(`CREATE TABLE IF NOT EXISTS hdtilt_coinpay_identities (
        sub TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE,
        email TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      // Playlists added as files (./files.js): ciphertext under a hash of the
      // token that opens it. orphaned_at: when no playlist named it any more.
      await adapter.query(`CREATE TABLE IF NOT EXISTS hdtilt_files (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        blob BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        orphaned_at TIMESTAMPTZ)`);
      await adapter.query('CREATE INDEX IF NOT EXISTS hdtilt_files_user ON hdtilt_files (user_id)');
    })());
  return {
    init,
    async emailForUsername(username) {
      await init();
      const { rows } = await adapter.query(
        `SELECT email FROM ${adapter.usersTable} WHERE lower(profile->>'username') = lower($1)`,
        [username],
      );
      return rows[0]?.email || null;
    },
    async getLibrary(userId) {
      await init();
      const { rows } = await adapter.query(
        'SELECT blob, version, updated_at FROM hdtilt_libraries WHERE user_id = $1',
        [userId],
      );
      return rows[0] ? { blob: rows[0].blob, version: rows[0].version, updatedAt: rows[0].updated_at } : null;
    },
    /** Write when `base` matches the stored version; null when someone else wrote first. */
    async putLibrary(userId, blob, base) {
      await init();
      const { rows } = await adapter.query(
        `INSERT INTO hdtilt_libraries (user_id, blob) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET blob = EXCLUDED.blob,
           version = hdtilt_libraries.version + 1, updated_at = now()
         WHERE $3::int IS NULL OR hdtilt_libraries.version = $3::int
         RETURNING version, updated_at`,
        [userId, blob, base ?? null],
      );
      return rows[0] ? { version: rows[0].version, updatedAt: rows[0].updated_at } : null;
    },
    /** Re-seal in place (migration): same version, only if nobody wrote meanwhile. */
    async replaceLibraryBlob(userId, before, after) {
      await init();
      await adapter.query('UPDATE hdtilt_libraries SET blob = $3 WHERE user_id = $1 AND blob = $2', [
        userId,
        before,
        after,
      ]);
    },
    async getVault(userId) {
      await init();
      const { rows } = await adapter.query('SELECT seal FROM hdtilt_vaults WHERE user_id = $1', [userId]);
      const seal = rows[0]?.seal;
      return typeof seal === 'string' ? JSON.parse(seal) : seal || null;
    },
    async createVault(userId, seal) {
      await init();
      const { rows } = await adapter.query(
        'INSERT INTO hdtilt_vaults (user_id, seal) VALUES ($1, $2::jsonb) ON CONFLICT (user_id) DO NOTHING RETURNING user_id',
        [userId, JSON.stringify(seal)],
      );
      return rows.length > 0;
    },
    async replaceVault(userId, seal) {
      await init();
      await adapter.query('UPDATE hdtilt_vaults SET seal = $2::jsonb, updated_at = now() WHERE user_id = $1', [
        userId,
        JSON.stringify(seal),
      ]);
    },
    async coinpayUser(sub) {
      await init();
      const { rows } = await adapter.query('SELECT user_id FROM hdtilt_coinpay_identities WHERE sub = $1', [sub]);
      return rows[0]?.user_id || null;
    },
    async coinpayForUser(userId) {
      await init();
      const { rows } = await adapter.query('SELECT sub, created_at FROM hdtilt_coinpay_identities WHERE user_id = $1', [
        userId,
      ]);
      return rows[0] ? { sub: rows[0].sub, createdAt: rows[0].created_at } : null;
    },
    /** 'linked' (new or already this account's), 'taken' (another account has it), 'conflict' (this account has another). */
    async linkCoinpay(sub, userId, email) {
      await init();
      const { rows } = await adapter.query(
        `INSERT INTO hdtilt_coinpay_identities (sub, user_id, email) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING sub`,
        [sub, userId, email || null],
      );
      if (rows.length) return 'linked';
      const owner = await this.coinpayUser(sub);
      if (owner === userId) return 'linked';
      return owner ? 'taken' : 'conflict';
    },
    async unlinkCoinpay(userId) {
      await init();
      await adapter.query('DELETE FROM hdtilt_coinpay_identities WHERE user_id = $1', [userId]);
    },
    async fileUse(userId) {
      await init();
      const { rows } = await adapter.query(
        'SELECT count(*)::int AS files, coalesce(sum(length(blob)), 0)::int AS bytes FROM hdtilt_files WHERE user_id = $1',
        [userId],
      );
      return rows[0];
    },
    async putFile(id, userId, blob) {
      await init();
      await adapter.query('INSERT INTO hdtilt_files (id, user_id, blob) VALUES ($1, $2, $3)', [id, userId, blob]);
    },
    async getFile(id) {
      await init();
      const { rows } = await adapter.query('SELECT blob FROM hdtilt_files WHERE id = $1', [id]);
      return rows[0] ? Buffer.from(rows[0].blob) : null;
    },
    async sweepFiles(userId, ids, keepMs) {
      await init();
      await adapter.query(
        `UPDATE hdtilt_files SET orphaned_at = CASE WHEN id = ANY($2::text[]) THEN NULL ELSE coalesce(orphaned_at, now()) END
         WHERE user_id = $1 AND (id = ANY($2::text[])) = (orphaned_at IS NOT NULL)`,
        [userId, ids],
      );
      await adapter.query(
        "DELETE FROM hdtilt_files WHERE user_id = $1 AND orphaned_at < now() - $2::float8 * interval '1 millisecond'",
        [userId, keepMs],
      );
    },
    async legacyLibraryCount() {
      await init();
      const { rows } = await adapter.query(
        "SELECT count(*)::int AS n, count(DISTINCT user_id)::int AS users FROM hdtilt_libraries WHERE blob NOT LIKE 'v2:%'",
      );
      return rows[0];
    },
  };
}

export function memoryStore(adapter) {
  const libs = new Map();
  const vaults = new Map();
  const coinpay = new Map(); // sub -> { userId, email, createdAt }
  const files = new Map(); // id -> { userId, blob, orphanedAt }
  return {
    init: async () => {},
    async fileUse(userId) {
      const mine = [...files.values()].filter((f) => f.userId === userId);
      return { files: mine.length, bytes: mine.reduce((n, f) => n + f.blob.length, 0) };
    },
    async putFile(id, userId, blob) {
      files.set(id, { userId, blob, orphanedAt: null });
    },
    async getFile(id) {
      return files.get(id)?.blob || null;
    },
    async sweepFiles(userId, ids, keepMs) {
      for (const [id, f] of files) {
        if (f.userId !== userId) continue;
        f.orphanedAt = ids.includes(id) ? null : (f.orphanedAt ?? Date.now());
        if (f.orphanedAt && f.orphanedAt < Date.now() - keepMs) files.delete(id);
      }
    },
    async emailForUsername(username) {
      const all = adapter.users ? [...adapter.users.values()] : [];
      const u = all.find((x) => x.profile?.username?.toLowerCase() === username.toLowerCase());
      return u?.email || null;
    },
    async getLibrary(userId) {
      return libs.get(userId) || null;
    },
    async putLibrary(userId, blob, base) {
      const cur = libs.get(userId);
      if (cur && base != null && cur.version !== base) return null;
      const next = { blob, version: (cur?.version || 0) + 1, updatedAt: new Date() };
      libs.set(userId, next);
      return { version: next.version, updatedAt: next.updatedAt };
    },
    async replaceLibraryBlob(userId, before, after) {
      const cur = libs.get(userId);
      if (cur && cur.blob === before) cur.blob = after;
    },
    async getVault(userId) {
      return vaults.get(userId) || null;
    },
    async createVault(userId, seal) {
      if (vaults.has(userId)) return false;
      vaults.set(userId, seal);
      return true;
    },
    async replaceVault(userId, seal) {
      vaults.set(userId, seal);
    },
    async coinpayUser(sub) {
      return coinpay.get(sub)?.userId || null;
    },
    async coinpayForUser(userId) {
      for (const [sub, v] of coinpay) if (v.userId === userId) return { sub, createdAt: v.createdAt };
      return null;
    },
    async linkCoinpay(sub, userId, email) {
      const owner = coinpay.get(sub)?.userId;
      if (owner) return owner === userId ? 'linked' : 'taken';
      if (await this.coinpayForUser(userId)) return 'conflict';
      coinpay.set(sub, { userId, email: email || null, createdAt: new Date() });
      return 'linked';
    },
    async unlinkCoinpay(userId) {
      for (const [sub, v] of coinpay) if (v.userId === userId) coinpay.delete(sub);
    },
    async legacyLibraryCount() {
      const legacy = [...libs.values()].filter((l) => !String(l.blob).startsWith('v2:'));
      return { n: legacy.length, users: legacy.length };
    },
  };
}

const page = (
  title,
  body,
) => `<!doctype html><html><body style="margin:0;background:#0b0f14;font-family:system-ui,sans-serif">
<div style="max-width:520px;margin:0 auto;padding:32px 24px;color:#e8eef5">
<h1 style="font-size:22px;margin:0 0 16px">${title}</h1>${body}
<p style="color:#8b98a8;font-size:13px;margin-top:28px">hdtilt · open-source IPTV player · <a style="color:#38bdf8" href="https://hdtilt.com">hdtilt.com</a></p>
</div></body></html>`;
const button = (href, label) =>
  `<p><a href="${href}" style="display:inline-block;background:#38bdf8;color:#04131c;font-weight:700;padding:12px 20px;border-radius:10px;text-decoration:none">${label}</a></p><p style="color:#8b98a8;font-size:13px;word-break:break-all">${href}</p>`;

/**
 * @param {{ env?: Record<string,string|undefined>, sendEmail?: Function, adapter?: object }} [opts]
 */
export function createAccounts(opts = {}) {
  const env = opts.env || process.env;
  const secret = env.HDTILT_JWT_SECRET;
  if (!secret && !opts.adapter) return null; // accounts off: a local install needs none
  const site = (env.SITE_URL || 'https://hdtilt.com').replace(/\/$/, '');
  const from = env.MAIL_FROM || 'hdtilt <noreply@hdtilt.com>';

  let sendEmail = opts.sendEmail;
  if (!sendEmail && env.RESEND_API_KEY) {
    const emailer = createEmailer({ resendApiKey: env.RESEND_API_KEY });
    sendEmail = async (m) => {
      const r = await emailer.send({ from, to: m.to, subject: m.subject, html: m.html, text: m.text });
      if (r && r.sent === false) throw new Error('could not send email');
      return r;
    };
  }
  if (!sendEmail) {
    // No mail service: a local install prints the message (links included) so
    // the account can still be confirmed; a public server says only that it could not send.
    const local = env.HDTILT_PUBLIC !== '1';
    sendEmail = async (m) =>
      console.warn(
        local
          ? `hdtilt mail to ${m.to}: ${m.subject}\n${m.text}`
          : `hdtilt: RESEND_API_KEY unset; "${m.subject}" not sent`,
      );
  }

  const adapter =
    opts.adapter ||
    (env.DATABASE_URL ? new PostgresAdapter({ connectionString: env.DATABASE_URL }) : new MemoryAdapter());
  // `opts.store` lets a test hand in a pre-filled store (legacy rows).
  const store = opts.store || (adapter instanceof PostgresAdapter ? postgresStore(adapter) : memoryStore(adapter));
  const files = createFiles({ store, site });
  // Profiles ride the same pg pool; with no database, an in-memory SQLite.
  let profilesReady = null;
  const profileStore = () =>
    (profilesReady ??= (async () => {
      if (adapter instanceof PostgresAdapter) {
        await store.init();
        return createProfileStore(adapter, { keyType: 'text' });
      }
      const db = globalThis.Bun
        ? new (await import('bun:sqlite')).Database(':memory:')
        : new (await import('node:sqlite')).DatabaseSync(':memory:');
      const profiles = createProfileStore(db);
      await profiles.migrate();
      return profiles;
    })());
  // The OLD server-held key (HDTILT_LIBRARY_KEY, or derived from the JWT secret).
  // Still the library's key for an account with no vault yet (refusing it
  // locked every library in v0.5.0); read by the one-shot migration when the
  // vault is created.
  const legacyBox = sealer(env.HDTILT_LIBRARY_KEY || `${secret || 'dev'}:library`);
  const legacyOn =
    String(env.LEGACY_KEY_MIGRATION ?? 'on')
      .trim()
      .toLowerCase() !== 'off';
  const mediaKey = createHash('sha256')
    .update(`${secret || 'hdtilt-dev-secret'}:media`)
    .digest();

  const auth = new AuthSystem({
    adapter,
    tokenOptions: { secret: secret || 'hdtilt-dev-secret', accessTokenExpiry: 3600, refreshTokenExpiry: 90 * 86400 },
    passwordOptions: {
      minLength: 8,
      requireUppercase: false,
      requireLowercase: false,
      requireNumbers: false,
      requireSpecialChars: false,
    },
    emailOptions: {
      sendEmail,
      fromEmail: from,
      verificationTemplate: ({ token }) => {
        const link = `${site}/verify?token=${encodeURIComponent(token)}`;
        return {
          subject: 'Confirm your email for hdtilt',
          text: `Confirm your email to finish creating your hdtilt account:\n\n${link}\n\nThe link works for 24 hours. If you did not sign up, ignore this email.`,
          html: page(
            'Confirm your email',
            `<p>One step left: confirm this address to finish creating your hdtilt account.</p>${button(link, 'Confirm email')}<p style="color:#8b98a8">The link works for 24 hours. If you did not sign up, ignore this email.</p>`,
          ),
        };
      },
      resetPasswordTemplate: ({ token }) => {
        const link = `${site}/reset?token=${encodeURIComponent(token)}`;
        return {
          subject: 'Reset your hdtilt password',
          text: `Choose a new password for hdtilt:\n\n${link}\n\nIf you did not ask for this, ignore this email; your password has not changed.`,
          html: page(
            'Reset your password',
            `<p>Choose a new password for your hdtilt account.</p>${button(link, 'Choose a new password')}<p style="color:#8b98a8">If you did not ask for this, ignore this email; your password has not changed.</p>`,
          ),
        };
      },
    },
  });

  const oauth = createOAuthServer({
    store: adapter instanceof PostgresAdapter ? oauthPostgresStore(sqlOver(adapter)) : oauthMemoryStore(),
    issuer: site,
    tokenPrefix: OAUTH_PREFIX,
    clients: {
      [CLI_CLIENT_ID]: { name: 'hdtilt CLI and TUI', redirectUris: ['http://127.0.0.1/callback', `${site}/oauth/cli`] },
      // The Roku app (roku/): signs in with a code shown on the TV (./tv.js).
      [TV_CLIENT_ID]: { name: 'hdtilt on your TV', redirectUris: [`${site}/oauth/device`] },
      ...PARTNER_CLIENTS,
    },
  });

  const publicUser = (u) => ({
    id: u.id,
    // A CoinPay-only account has a made-up address: it is nobody's email.
    email: isPlaceholderEmail(u.email) ? null : u.email,
    username: u.profile?.username || null,
    emailVerified: Boolean(u.emailVerified) && !isPlaceholderEmail(u.email),
    coinpayOnly: isCoinpayOnly(u),
  });

  // Sign in with CoinPay (./coinpay.js): null when no client is configured.
  const coinpay = createCoinpaySignIn({
    env,
    site,
    adapter,
    store,
    auth,
    publicUser,
    profileStore,
    fetch: opts.coinpayFetch ?? coinpayFetch,
    base: env.COINPAY_BASE_URL || undefined,
  });

  async function whoFrom(authorization) {
    const m = /^Bearer\s+(.+)$/i.exec(authorization || '');
    if (!m) return null;
    // A CLI or TUI signed in through OAuth carries an opaque ht_at_ token.
    if (m[1].startsWith(`${OAUTH_PREFIX}_at_`)) {
      await store.init();
      const t = await oauth.verifyAccessToken(m[1]);
      return t ? { userId: t.userId, via: 'oauth' } : null;
    }
    try {
      const claims = await auth.validateToken(m[1]);
      return claims?.userId ? claims : null;
    } catch {
      return null;
    }
  }

  const deviceFlow = createDeviceFlow({ oauth, site });

  return {
    store,
    auth,
    oauth,
    /** Sign-in with a code shown on a TV (./tv.js). */
    device: {
      start: (body) => deviceFlow.start(body),
      lookup: (code) => deviceFlow.lookup(code),
      async decide(claims, code, decision) {
        await store.init();
        return deviceFlow.decide(claims.userId, code, decision);
      },
      async poll(body) {
        await store.init();
        return deviceFlow.poll(body);
      },
    },
    coinpay,
    /** Validate an /oauth/authorize query, then approve or deny it for a signed-in user. */
    async authorize(claims, query, decision) {
      await store.init();
      const p = oauth.validateAuthorize(query);
      if (decision === 'deny') return { redirect: oauth.denyUrl({ redirectUri: p.redirectUri, state: query.state }) };
      if (decision === 'approve') {
        return {
          redirect: await oauth.approve({
            userId: claims.userId,
            clientId: p.clientId,
            redirectUri: p.redirectUri,
            codeChallenge: p.codeChallenge,
            scope: p.scope,
            state: query.state,
          }),
        };
      }
      return { clientName: p.clientName, scope: p.scope, about: CLIENT_ABOUT[p.clientId] || null };
    },
    async token(body) {
      await store.init();
      return oauth.token(body);
    },
    async revoke(token) {
      await store.init();
      await oauth.revoke(token);
    },
    async register({ username, email, password, ...fields }) {
      username = String(username || '').trim();
      email = String(email || '')
        .trim()
        .toLowerCase();
      if (!USERNAME.test(username))
        throw new Error('Pick a username of 3 to 30 letters, numbers, dots, dashes or underscores');
      if (!EMAIL.test(email)) throw new Error('That email address does not look right');
      if (String(password || '').length < 8) throw new Error('Use a password of at least 8 characters');
      const check = validateProfile({ ...fields, email });
      if (!check.ok) {
        const err = new Error(Object.values(check.errors)[0]);
        err.code = 'invalid_profile';
        err.fields = check.errors;
        throw err;
      }
      await store.init();
      if (await store.emailForUsername(username)) throw new Error('That username is taken');
      let created;
      try {
        created = await auth.register({ email, password, profile: { username } });
      } catch (e) {
        // Same answer whether or not the address exists, so the form cannot be
        // used to find out who has an account.
        if (/exist/i.test(e.message)) return { ok: true, sent: true };
        if (/unique|duplicate/i.test(e.message)) throw new Error('That username is taken');
        throw e;
      }
      try {
        await saveSignupProfile(await profileStore(), created.user.id, check.profile, { email });
      } catch (e) {
        // The account exists and the email is on its way: a profile that did not
        // save is filled in later from the account sheet, never a failed signup.
        console.warn(`hdtilt: signup profile not saved: ${e.message}`);
      }
      return { ok: true, sent: true };
    },
    /** GET/PUT/PATCH /api/v1/me/profile for a signed-in user (Web Request in, Response out). */
    async profile(claims, request) {
      const handlers = createProfileHandlers({
        store: await profileStore(),
        getUser: async () => {
          const u = await adapter.getUserById(claims.userId);
          return u ? { id: u.id, email: u.email } : null;
        },
      });
      const handle = handlers[request.method];
      return handle
        ? handle(request)
        : new Response(JSON.stringify({ error: 'GET, PUT or PATCH' }), {
            status: 405,
            headers: { 'content-type': 'application/json' },
          });
    },
    async verify(token) {
      let r;
      try {
        r = await auth.verifyEmail(token);
      } catch {
        // A link clicked twice: say "already confirmed" rather than "broken",
        // but only for a link we signed, so this cannot probe accounts.
        try {
          const p = jwt.verify(String(token), secret || 'hdtilt-dev-secret');
          const u = p?.type === 'email_verification' && (await adapter.getUserById(p.userId));
          if (u?.emailVerified) {
            const err = new Error('This email is already confirmed. Sign in to continue.');
            err.code = 'already_verified';
            throw err;
          }
        } catch (inner) {
          if (inner.code === 'already_verified') throw inner;
        }
        throw new Error('That link has expired or was already used. Sign in, or ask for a new one.');
      }
      // verifyEmail hands back the user as it was before the update.
      return { user: publicUser((await adapter.getUserById(r.user.id)) || r.user), tokens: r.tokens };
    },
    async login({ login, password }) {
      const id = String(login || '').trim();
      const email = id.includes('@') ? id.toLowerCase() : await store.emailForUsername(id);
      // A CoinPay-only account has no password: only CoinPay signs into it.
      if (!email || isPlaceholderEmail(email)) throw new Error('Wrong username or password');
      try {
        const r = await auth.login({ email, password });
        return { user: publicUser(r.user), tokens: r.tokens };
      } catch (e) {
        if (/verif/i.test(e.message)) {
          const err = new Error('Confirm your email first: check your inbox, or send the link again');
          err.code = 'unverified';
          err.email = email;
          throw err;
        }
        throw new Error('Wrong username or password');
      }
    },
    async resendVerification(email) {
      const u = await adapter.getUserByEmail(
        String(email || '')
          .trim()
          .toLowerCase(),
      );
      if (u && !u.emailVerified && !isPlaceholderEmail(u.email)) {
        const token = await auth.tokenUtils.generateEmailVerificationToken(u.id);
        await auth._sendVerificationEmail(u.email, token);
      }
      return { ok: true };
    },
    async forgot(email) {
      if (isPlaceholderEmail(email)) return { ok: true };
      try {
        await auth.resetPassword(
          String(email || '')
            .trim()
            .toLowerCase(),
        );
      } catch {}
      return { ok: true };
    },
    async reset({ token, password }) {
      if (String(password || '').length < 8) throw new Error('Use a password of at least 8 characters');
      await auth.resetPasswordConfirm({ token, password });
      return { ok: true };
    },
    async refresh(refreshToken) {
      const r = await auth.refreshToken(refreshToken);
      return { tokens: r.tokens };
    },
    async logout({ refreshToken, accessToken }) {
      try {
        await auth.logout(refreshToken, accessToken);
      } catch {}
      return { ok: true };
    },
    whoFrom,
    /**
     * The media cookie: video, segment and logo requests cannot carry a bearer
     * token, so a signed `userId.expiry.mac` rides along as an HttpOnly cookie.
     */
    mediaToken(userId, ttlMs = 30 * 86400_000) {
      const body = `${userId}.${Date.now() + ttlMs}`;
      return `${body}.${createHmac('sha256', mediaKey).update(body).digest('base64url')}`;
    },
    mediaUser(token) {
      const parts = String(token || '').split('.');
      if (parts.length !== 3) return null;
      const [userId, exp, mac] = parts;
      const want = createHmac('sha256', mediaKey).update(`${userId}.${exp}`).digest('base64url');
      const a = Buffer.from(mac);
      const b = Buffer.from(want);
      if (a.length !== b.length || !timingSafeEqual(a, b) || !(Number(exp) > Date.now())) return null;
      return userId;
    },
    async me(claims) {
      const u = await adapter.getUserById(claims.userId);
      if (!u) throw new Error('No such account');
      return publicUser(u);
    },
    /** Playlists added as files (./files.js). */
    files,
    async getLibrary(claims) {
      const row = await store.getLibrary(claims.userId);
      if (!row) return { data: null, version: 0 };
      if (!isSealedLibrary(row.blob)) {
        // No vault yet: the library is still under the server key, read as
        // before v0.5.0. Creating the vault (its first unlock) re-seals it.
        if (legacyOn && !(await store.getVault(claims.userId))) {
          return { data: legacyBox.open(row.blob), version: row.version, updatedAt: row.updatedAt };
        }
        throw new VaultLockedError(dataKeyFor(claims.userId) ? 'legacy_unmigrated' : 'vault_locked');
      }
      return { data: await openLibrary(claims.userId, row.blob), version: row.version, updatedAt: row.updatedAt };
    },
    async putLibrary(claims, { data, baseVersion }) {
      // No vault yet: sealed under the server key, as before v0.5.0. With a
      // vault, VaultLockedError (423) while locked: the device keeps its copy.
      const blob =
        !legacyOn || (await store.getVault(claims.userId))
          ? await sealLibrary(claims.userId, data ?? {})
          : legacyBox.seal(data ?? {});
      if (blob.length > MAX_LIBRARY) throw new Error('That library is too large to sync');
      const r = await store.putLibrary(claims.userId, blob, baseVersion);
      if (!r) {
        const err = new Error('Changed on another device; pull first');
        err.code = 'conflict';
        throw err;
      }
      // Saved is saved: tidying up after it may fail without saying so to anyone.
      await files.sweep(claims.userId, data).catch((e) => console.error(`hdtilt: file sweep: ${e.message}`));
      return r;
    },

    /* ---- key vault (./vault.js): the browser does the crypto ---- */
    async vaultStatus(claims) {
      const seal = await store.getVault(claims.userId);
      return { userId: claims.userId, exists: Boolean(seal), seal, ...unlockStore().status(claims.userId) };
    },
    async createVault(claims, { seal }) {
      if (!isSealRecord(seal)) throw Object.assign(new Error('A sealed vault record is required'), { status: 400 });
      if (!(await store.createVault(claims.userId, seal))) {
        throw Object.assign(new Error('You already have a key vault'), { status: 409 });
      }
      return { exists: true };
    },
    async rewrapVault(claims, { seal, dek }) {
      const current = await store.getVault(claims.userId);
      if (!current) throw new VaultLockedError('vault_missing');
      if (!isSealRecord(seal) || !(await verifyRewrap(claims.userId, current, seal, dek))) {
        throw Object.assign(new Error('That does not open your vault'), { status: 403 });
      }
      await store.replaceVault(claims.userId, seal);
      return { exists: true };
    },
    async unlockVault(claims, { dek, ttl }) {
      const seal = await store.getVault(claims.userId);
      if (!seal) throw new VaultLockedError('vault_missing');
      const status = await unlockWithDataKey(claims.userId, seal, dek, ttlSeconds(ttl));
      // One-shot migration of a library still under the old server key.
      let migrated = 0;
      const row = await store.getLibrary(claims.userId);
      if (row && !isSealedLibrary(row.blob) && legacyOn) {
        try {
          const plain = legacyBox.open(row.blob);
          await store.replaceLibraryBlob(claims.userId, row.blob, await sealLibrary(claims.userId, plain));
          migrated = 1;
        } catch (e) {
          console.error(`hdtilt: could not re-seal the library of ${claims.userId}: ${e.message}`);
        }
      }
      return { ...status, migration: { migrated } };
    },
    async lockVault(claims) {
      unlockStore().lock(claims.userId);
      return { unlocked: false, expiresAt: null };
    },
    legacyLibraryCount: () => store.legacyLibraryCount(),
  };
}
