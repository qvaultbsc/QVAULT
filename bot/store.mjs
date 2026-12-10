// QVault bot storage: users (vault + AES-256-GCM encrypted seed + one-time-key state), cached key trees, trade log.
// The key-state JSON is written BEFORE a signature leaves the process: losing it is the only way to reuse a key.
import Database from "better-sqlite3";
import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function openStore(path, masterKeyHex) {
    const key = Buffer.from(masterKeyHex || "", "hex");
    if (key.length !== 32) throw new Error("QV_MASTER_KEY must be 32 bytes of hex (64 chars)");
    mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (user_id INTEGER PRIMARY KEY, vault TEXT NOT NULL, seed_enc TEXT NOT NULL,
            state TEXT NOT NULL, created_at INTEGER NOT NULL, backed_up INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS trees (vault TEXT NOT NULL, epoch INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (vault, epoch));
        CREATE TABLE IF NOT EXISTS trades (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, vault TEXT, kind TEXT, token TEXT,
            amount TEXT, tx TEXT, ok INTEGER, note TEXT, at INTEGER);
        -- web login: the bot hands out a single-use link (logins), the page keeps a session cookie (sessions). Only hashes are stored.
        CREATE TABLE IF NOT EXISTS logins (code_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
        -- a Telegram account connected (with a connect code) to a vault made on the web
        CREATE TABLE IF NOT EXISTS links (tg_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, at INTEGER NOT NULL);
    `);
    // connect codes: QV-XXXX-XXXX, no look-alike characters (0/O, 1/I/L), ~40 bits; single use, 10 min, attempts rate-limited by the caller
    const ABC = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
    const shortCode = () => { const b = crypto.randomBytes(8); let c = ""; for (let i = 0; i < 8; i++) c += ABC[b[i] % ABC.length]; return `QV-${c.slice(0, 4)}-${c.slice(4)}`; };
    const norm = (c) => String(c || "").toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/^QV/, "");
    const now = () => Math.floor(Date.now() / 1000);
    const h = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
    const tok = () => crypto.randomBytes(24).toString("base64url");
    const enc = (plain) => {
        const iv = crypto.randomBytes(12);
        const c = crypto.createCipheriv("aes-256-gcm", key, iv);
        const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
        return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
    };
    const dec = (b64) => {
        const b = Buffer.from(b64, "base64");
        const d = crypto.createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
    };
    const q = {
        get: db.prepare("SELECT * FROM users WHERE user_id = ?"),
        all: db.prepare("SELECT * FROM users"),
        byVault: db.prepare("SELECT * FROM users WHERE vault = ?"),
        put: db.prepare("INSERT INTO users (user_id, vault, seed_enc, state, created_at) VALUES (?, ?, ?, ?, ?)"),
        state: db.prepare("UPDATE users SET state = ? WHERE user_id = ?"),
        backed: db.prepare("UPDATE users SET backed_up = 1 WHERE user_id = ?"),
        del: db.prepare("DELETE FROM users WHERE user_id = ?"),
        tree: db.prepare("SELECT data FROM trees WHERE vault = ? AND epoch = ?"),
        putTree: db.prepare("INSERT OR REPLACE INTO trees (vault, epoch, data) VALUES (?, ?, ?)"),
        trade: db.prepare("INSERT INTO trades (user_id, vault, kind, token, amount, tx, ok, note, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"),
        putLogin: db.prepare("INSERT INTO logins (code_hash, user_id, expires) VALUES (?, ?, ?)"),
        getLogin: db.prepare("SELECT user_id FROM logins WHERE code_hash = ? AND expires > ?"),
        delLogin: db.prepare("DELETE FROM logins WHERE code_hash = ?"),
        putSess: db.prepare("INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)"),
        getSess: db.prepare("SELECT user_id FROM sessions WHERE token_hash = ? AND expires > ?"),
        delSess: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
        purge: db.prepare("DELETE FROM logins WHERE expires <= ?"),
        purgeS: db.prepare("DELETE FROM sessions WHERE expires <= ?"),
        getLink: db.prepare("SELECT user_id FROM links WHERE tg_id = ?"),
        putLink: db.prepare("INSERT OR REPLACE INTO links (tg_id, user_id, at) VALUES (?, ?, ?)"),
        delLink: db.prepare("DELETE FROM links WHERE tg_id = ?"),
    };
    const row = (r) => (r ? { userId: r.user_id, vault: r.vault, seed: dec(r.seed_enc), state: JSON.parse(r.state), backedUp: !!r.backed_up } : null);
    return {
        getUser: (userId) => row(q.get.get(userId)),
        allUsers: () => q.all.all().map(row),
        userByVault: (vault) => row(q.byVault.get(vault)),
        addUser: (userId, vault, seed, state) => q.put.run(userId, vault, enc(seed), JSON.stringify(state), Math.floor(Date.now() / 1000)),
        saveState: (userId, state) => q.state.run(JSON.stringify(state), userId),
        markBackedUp: (userId) => q.backed.run(userId),
        removeUser: (userId) => q.del.run(userId),
        getTree: (vault, epoch) => q.tree.get(vault, epoch)?.data || null,
        putTree: (vault, epoch, data) => q.putTree.run(vault, epoch, Buffer.from(data)),
        /** single-use web login code for a Telegram user (10 min) */
        newLogin: (userId, ttl = 600) => { q.purge.run(now()); q.purgeS.run(now()); const c = shortCode(); q.putLogin.run(h(norm(c)), userId, now() + ttl); return c; },
        /** redeem a connect code once (any spacing/case, with or without "QV-") → userId or null */
        useLogin: (code) => { const k = h(norm(code)); const r = q.getLogin.get(k, now()); q.delLogin.run(k); return r ? r.user_id : null; },
        /** Telegram id → the vault owner it is connected to (or itself) */
        resolveTg: (tgId) => q.getLink.get(tgId)?.user_id ?? tgId,
        linkTg: (tgId, userId) => q.putLink.run(tgId, userId, now()),
        unlinkTg: (tgId) => q.delLink.run(tgId).changes > 0,
        /** a fresh id for a vault made on the web (negative, so it never collides with a Telegram id) */
        /** delete everything that can sign for this user's vault (seed, key state, trees) plus their sessions and Telegram links */
        forgetUser: (userId) => {
            const u = q.get.get(userId); if (!u) return null;
            db.transaction(() => {
                db.prepare("DELETE FROM trees WHERE vault = ?").run(u.vault);
                db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
                db.prepare("DELETE FROM links WHERE user_id = ?").run(userId);
                db.prepare("DELETE FROM logins WHERE user_id = ?").run(userId);
                q.del.run(userId);
            })();
            db.pragma("wal_checkpoint(TRUNCATE)");   // don't leave the old row in the WAL file
            return u.vault;
        },
        newWebUserId: () => { for (;;) { const id = -(crypto.randomBytes(6).readUIntBE(0, 6) + 1); if (!q.get.get(id)) return id; } },
        newSession: (userId, ttl = 30 * 86400) => { const t = tok() + tok(); q.putSess.run(h(t), userId, now() + ttl); return t; },
        sessionUser: (token) => (token ? q.getSess.get(h(token), now())?.user_id ?? null : null),
        dropSession: (token) => token && q.delSess.run(h(token)),
        logTrade: (t) => q.trade.run(t.userId, t.vault, t.kind, t.token || null, t.amount != null ? String(t.amount) : null, t.tx || null, t.ok ? 1 : 0, t.note || null, Math.floor(Date.now() / 1000)),
    };
}
