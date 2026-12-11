// QVault web server: the site, its JSON API (vault deployment and relaying) and, optionally, the Telegram bot.
//   QV_MODE=mainnet node web/server.mjs   BNB Smart Chain; reads mainnet/.env (see mainnet/.env.example)
//   node web/server.mjs                   local mode: a private anvil fork of BSC with a faucet, no real funds
import http from "node:http";
import { readFileSync, existsSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import crypto from "node:crypto";
import { ethers } from "ethers";
import { openStore } from "../bot/store.mjs";
import { createEngine } from "../bot/engine.mjs";
import { createMultichain } from "./multichain.mjs";
import { makeProvider, bnbPrice, routeOf, planTrade, tokenInfo, indexHoldings, indexLogo } from "../bot/chain.mjs";
import { startQVaultBot } from "../bot/bot.mjs";
import { DOCS } from "../bot/docs.mjs";
import { digits as wotsDigits } from "../js/qvault.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const MODE = process.env.QV_MODE === "mainnet" ? "mainnet" : "local";
const LOCAL = `${ROOT}${MODE}`;   // local/ or mainnet/: .env, database
mkdirSync(LOCAL, { recursive: true });
const envPath = `${LOCAL}/.env`;
if (MODE === "mainnet" && !existsSync(envPath)) throw new Error("mainnet/.env missing");
if (!existsSync(envPath)) { writeFileSync(envPath, `QV_MASTER_KEY=${crypto.randomBytes(32).toString("hex")}\n`); chmodSync(envPath, 0o600); }
for (const line of readFileSync(envPath, "utf8").split("\n")) { const m = line.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; }

const HOST = process.env.QV_WEB_HOST || "127.0.0.1";
const PORT = Number(process.env.QV_WEB_PORT || 8790);
const MAINNET = MODE === "mainnet";
const CHAIN = MAINNET ? (process.env.BSC_RPC || "https://bsc-dataseed.bnbchain.org") : (process.env.QV_LOCAL_RPC || "http://127.0.0.1:18546");
const INDEX = process.env.QV_INDEX_DB || "";   // optional read-only token index (SQLite): routes, holdings, logos
// PUBLIC opens the Telegram bot to everyone (the site is always public: it holds no keys)
const PUBLIC = process.env.QV_PUBLIC === "1";
const PUBLIC_URL = (process.env.QV_PUBLIC_URL || `http://${HOST}:${PORT}`).replace(/\/$/, "");
const CREATE_PER_HOUR = Number(process.env.QV_CREATE_PER_HOUR || 20);   // the relayer pays each vault deployment: cap it
const creating = new Set();   // IPs with a vault deployment in flight (no double deploy on a double click)
let BOT_NAME = null;
// client IP: the socket, or X-Forwarded-For when the request comes through a trusted reverse proxy
// trusted proxies: loopback plus QV_TRUSTED_PROXIES (comma-separated IPs)
const TRUSTED = new Set(String(process.env.QV_TRUSTED_PROXIES || "").split(",").map((x) => x.trim()).filter(Boolean));
const ipOf = (req) => {
    const r = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    const trusted = /^(::1|127\.)/.test(r) || TRUSTED.has(r);
    const xff = req.headers["x-forwarded-for"];
    return trusted && xff ? String(xff).split(",").at(-1).trim() : r;   // last hop = what our own proxy saw
};
const hits = new Map();   // key → timestamps (simple sliding-window rate limit)
const hit = (key, max, sec) => { const t = Date.now(); const a = (hits.get(key) || []).filter((x) => x > t - sec * 1000); if (a.length >= max) { hits.set(key, a); return false; } a.push(t); hits.set(key, a); return true; };
/** new-vault caps: per IP (QV_CREATE_PER_IP / hour) and overall (QV_CREATE_PER_HOUR) — the relayer pays every deployment */
const capOk = (ip) => hit(`create:${ip}`, Number(process.env.QV_CREATE_PER_IP || 3), 3600) && hit("create:all", CREATE_PER_HOUR, 3600);

const provider = makeProvider(CHAIN);
const mk = (tag) => new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes(`${process.env.QV_MASTER_KEY}:${tag}`)), provider);
const deployer = mk("local-deployer");   // local only: fixed key → the factory lands at the same address after every chain reset
const relayer = MAINNET ? new ethers.Wallet(process.env.QV_RELAYER_KEY, provider) : mk("local-relayer");
const store = openStore(`${LOCAL}/${MAINNET ? "qvault" : "qvault-local"}.db`, process.env.QV_MASTER_KEY);
const art = JSON.parse(readFileSync(`${ROOT}out/QVaultFactory.sol/QVaultFactory.json`, "utf8"));
const factoryAddr = MAINNET ? ethers.getAddress(process.env.QV_FACTORY || ethers.ZeroAddress) : ethers.getCreateAddress({ from: deployer.address, nonce: 0 });
if (MAINNET && factoryAddr === ethers.ZeroAddress) throw new Error("QV_FACTORY not set — deploy the factory first (node mainnet/deploy-factory.mjs)");
let engine;
let implAddr = null;
// Multichain vaults (the browser extension): on when QV_MC_FACTORY is set. QV_RPC_<KEY> points a network at your own node
// (e.g. QV_RPC_ETH); networks without one use the public endpoints in js/chains.mjs.
const mc = MAINNET && process.env.QV_MC_FACTORY ? createMultichain({
    factory: ethers.getAddress(process.env.QV_MC_FACTORY), relayerKey: process.env.QV_RELAYER_KEY, hit,
    rpcOverrides: { bsc: CHAIN, ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => k.startsWith("QV_RPC_") && v).map(([k, v]) => [k.slice(7).toLowerCase(), v])) },
}) : null;

/* ── live on-chain stats: an incremental scan of the factory + every vault's events since the factory block ── */
const DEPLOY_BLOCK = Number(process.env.QV_FACTORY_BLOCK || 138445113);
const T = {
    created: ethers.id("VaultCreated(address,address,bytes32,bytes32)"),
    executed: ethers.id("Executed(uint32,uint32,uint256)"), failed: ethers.id("Failed(uint32,uint32,bytes)"),
    expired: ethers.id("Expired(uint32,uint32)"), rotated: ethers.id("Rotated(uint32,bytes32,bytes32)"), deposit: ethers.id("Deposit(address,uint256)"),
};
const KIND = Object.fromEntries(Object.entries(T).map(([k, v]) => [v, k]));
const scan = { last: DEPLOY_BLOCK - 1, vaults: new Set(), counts: { executed: 0, failed: 0, expired: 0, rotated: 0, deposit: 0 }, deposits: 0n, recent: [], busy: null, cache: null, at: 0 };
async function scanTo(head) {
    for (let from = scan.last + 1; from <= head; from += 5000) {
        const to = Math.min(head, from + 4999);
        const made = await provider.getLogs({ address: factoryAddr, topics: [T.created], fromBlock: from, toBlock: to });
        for (const l of made) { const v = ethers.getAddress("0x" + l.topics[1].slice(26)); scan.vaults.add(v); scan.recent.push({ kind: "created", vault: v, block: l.blockNumber }); }
        if (scan.vaults.size) {
            const evs = await provider.getLogs({ address: [...scan.vaults], topics: [[T.executed, T.failed, T.expired, T.rotated, T.deposit]], fromBlock: from, toBlock: to });
            for (const l of evs) {
                const k = KIND[l.topics[0]]; scan.counts[k]++;
                if (k === "deposit") scan.deposits += BigInt("0x" + l.data.slice(2, 66));
                scan.recent.push({ kind: k, vault: ethers.getAddress(l.address), block: l.blockNumber });
            }
        }
        scan.last = to;
    }
    scan.recent.sort((a, b) => b.block - a.block);
    scan.recent = scan.recent.slice(0, 40);
}
async function stats() {
    if (scan.cache && Date.now() - scan.at < 20_000) return scan.cache;
    if (!scan.busy) scan.busy = (async () => {
        const head = await provider.getBlockNumber();
        await scanTo(head);
        const vaults = [...scan.vaults];
        const bals = await Promise.all(vaults.slice(0, 500).map((v) => provider.getBalance(v).catch(() => 0n)));
        const c = scan.counts;
        scan.cache = { head, vaults: vaults.length, actions: c.executed + c.failed + c.expired, trades: c.executed, keysBurned: c.executed + c.failed + c.expired + c.rotated,
            rotations: c.rotated, deposits: c.deposit, tvl: fmt(bals.reduce((a, b) => a + b, 0n), 4),
            recent: scan.recent.map((r) => ({ ...r, ago: Math.max(0, Math.round((head - r.block) * 0.45)) })) };
        scan.at = Date.now();
    })().finally(() => { scan.busy = null; });
    await scan.busy;
    return scan.cache;
}

/* ── WOTS playground: the real digits of a message, plus three demo chains (demo key, never a vault's) ── */
function wotsDemo(msg) {
    const digest = ethers.keccak256(ethers.toUtf8Bytes(msg));
    const d = wotsDigits(digest);
    const pubSeed = ethers.getBytes(ethers.id("qvault-playground-pubseed"));
    const step = (x, i, s) => ethers.keccak256(ethers.concat([pubSeed, ethers.zeroPadValue(ethers.toBeHex((i << 8) | s), 32), x]));
    const chains = [0, 1, 66].map((i) => {
        let x = ethers.id(`qvault-playground-sk-${i}`); const sk = x; let sig = null;
        for (let s = 0; s < 15; s++) { if (s === d[i]) sig = x; x = step(x, i, s); }
        return { i, d: d[i], sk, sig: sig ?? x, pk: x };
    });
    const signHashes = d.reduce((a, v) => a + v, 0);
    return { digest, digits: d, checksum: d.slice(0, 64).reduce((a, v) => a + (15 - v), 0), chains, signHashes, verifyHashes: 67 * 15 - signHashes };
}

/** The local chain restarts from a fresh fork: (re)deploy the factory, refill gas, re-create the vault at its old address. */
async function ensureChain() {
    for (const w of [deployer, relayer]) {
        const bal = await provider.getBalance(w.address);
        if (bal < ethers.parseEther("50")) await provider.send("anvil_setBalance", [w.address, "0x" + ethers.parseEther("100").toString(16)]);
    }
    if ((await provider.getCode(factoryAddr)) === "0x") {
        if (await provider.getTransactionCount(deployer.address) !== 0) throw new Error("local deployer nonce moved; reset the chain");
        const f = await new ethers.ContractFactory(art.abi, art.bytecode.object, deployer).deploy(0n, deployer.address, { gasPrice: ethers.parseUnits("0.1", "gwei") });
        await f.waitForDeployment();
        console.log("[local] factory deployed", factoryAddr);
        engine = engine || mkEngine();
        for (const u of store.allUsers()) {   // fresh chain: each vault (same seed → same CREATE2 address) starts again at key 0
            store.removeUser(u.userId);
            await engine.importVault(u.userId, ethers.Mnemonic.entropyToPhrase(ethers.getBytes(u.seed)));
            if (u.backedUp) store.markBackedUp(u.userId);
            console.log("[local] vault re-created after chain reset", u.vault);
        }
    }
}
const mkEngine = () => createEngine({ provider, relayerKey: relayer.privateKey, factory: factoryAddr, store,
    gasGwei: process.env.QV_GAS_GWEI || "0.1", blockrazor: MAINNET ? (process.env.BLOCKRAZOR_AUTH || null) : null });

const json = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj, (k, v) => (typeof v === "bigint" ? v.toString() : v))); };
const body = (req) => new Promise((ok, bad) => { let d = ""; req.on("data", (c) => { d += c; if (d.length > 1e5) req.destroy(); }); req.on("end", () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { bad(e); } }); });
const fmt = (wei, d = 5) => Number(ethers.formatEther(wei)).toFixed(d);

// The site is NON-CUSTODIAL: the 24 words are made and used only in the visitor's browser and never reach this server.
// The server sees public data only (key-tree root, signed actions) and pays gas: it deploys vaults and relays signatures.
// Trading with stored keys is the Telegram bot only, and only after the user imports their own words there.
async function api(path, req, res, q) {
    if (req.method === "POST") {
        // CSRF: JSON only, and a browser Origin (when sent) must be this site
        if (!String(req.headers["content-type"] || "").startsWith("application/json")) return json(res, 415, { error: "JSON only" });
        const origin = req.headers.origin;
        // the QVault browser extension calls the API from its own origin; websites other than this one may not
        if (origin && !/^(chrome|moz)-extension:\/\//.test(origin) && new URL(origin).host !== req.headers.host) return json(res, 403, { error: "cross-site request refused" });
    }
    const ip = ipOf(req);
    if (path.startsWith("/api/mc/")) {
        if (!mc) return json(res, 404, { error: "multichain is not enabled" });
        if (path === "/api/mc/chains") return json(res, 200, { chains: mc.chainsInfo(), factory: mc.factory, relayer: mc.relayerAddress });
        if (path === "/api/mc/prices") return json(res, 200, await mc.prices());
        if (path === "/api/mc/params") {
            const callGas = BigInt(Math.min(5_000_000, Math.max(21_000, Number(q.get("callGas")) || 100_000)));
            return json(res, 200, { ...(await mc.params(Number(q.get("chain")), callGas, q.get("activate") === "1")), callGas });
        }
        if (path === "/api/mc/vault") {
            const chainId = Number(q.get("chain"));
            const st = await mc.vaultState(chainId, String(q.get("addr") || ""));
            return json(res, 200, { ...st, bal: fmt(st.balWei, 8), positions: chainId === 56 ? indexHoldings(st.vault, INDEX) : [] });
        }
        if (path === "/api/mc/status") {   // the vault on every network: deployed or not, and its native balance
            const addr = String(q.get("addr") || "");
            if (!ethers.isAddress(addr)) return json(res, 400, { error: "bad address" });
            const one = (id) => Promise.race([mc.vaultState(id, ethers.getAddress(addr)), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 6000))])
                .then((st) => ({ chainId: id, exists: st.exists, balWei: String(st.balWei), keysLeft: st.keysLeft }), () => ({ chainId: id, error: true }));
            return json(res, 200, { vault: ethers.getAddress(addr), chains: await Promise.all([...mc.net.keys()].map(one)) });
        }
        if (path === "/api/mc/token") {   // an ERC-20 on any network: symbol, decimals and a holder's balance
            const chainId = Number(q.get("chain")), ca = String(q.get("ca") || ""), holder = String(q.get("holder") || "");
            if (!ethers.isAddress(ca) || (holder && !ethers.isAddress(holder))) return json(res, 400, { error: "bad address" });
            const t = new ethers.Contract(ca, ["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"], mc.N(chainId).provider);
            try {
                const [symbol, name, decimals, bal] = await Promise.all([t.symbol(), t.name().catch(() => ""), t.decimals(), holder ? t.balanceOf(holder) : 0n]);
                return json(res, 200, { chainId, token: ethers.getAddress(ca), symbol: String(symbol).slice(0, 24), name: String(name).slice(0, 48), decimals: Number(decimals), bal: String(bal) });
            } catch { return json(res, 404, { error: "Not a token on this network." }); }
        }
        if (req.method === "POST" && path === "/api/mc/relay") {
            if (!hit(`relay:${ip}`, 30, 600)) return json(res, 429, { error: "Too many actions. Wait a few minutes." });
            return json(res, 200, await mc.relay(await body(req), ip));
        }
        return json(res, 404, { error: "not found" });
    }
    if (path === "/api/docs") return json(res, 200, { docs: DOCS });
    if (path === "/api/stats") return json(res, 200, await stats());
    if (path === "/api/wots") return json(res, 200, wotsDemo(String(q.get("msg") || "").slice(0, 500)));
    if (!implAddr) implAddr = await new ethers.Contract(factoryAddr, ["function implementation() view returns (address)"], provider).implementation().catch(() => null);
    if (path === "/api/state") {
        const [block, px] = await Promise.all([provider.getBlockNumber(), bnbPrice(provider)]);
        const relayerBal = await provider.getBalance(relayer.address).catch(() => 0n);
        return json(res, 200, { local: !MAINNET, mode: MODE, block, bnbUsd: px, chainId: 56, factory: factoryAddr, implementation: implAddr, relayer: relayer.address,
            relayerBal: fmt(relayerBal, 5), relayerLow: relayerBal < ethers.parseEther("0.0005"), bot: BOT_NAME, botUrl: BOT_NAME ? `https://t.me/${BOT_NAME}` : null });
    }
    const fac = new ethers.Contract(factoryAddr, ["function predict(bytes32,bytes32,bytes32) view returns (address)"], provider);
    const isVault = async (a) => implAddr && (await provider.getCode(a)).toLowerCase().includes(implAddr.slice(2).toLowerCase());
    if (path === "/api/predict") {   // public root + pubSeed → vault address (the browser checks words without sending them)
        const root = String(q.get("root")), pub = String(q.get("pubSeed"));
        if (!/^0x[0-9a-fA-F]{64}$/.test(root) || !/^0x[0-9a-fA-F]{64}$/.test(pub)) return json(res, 400, { error: "bad root or pubSeed" });
        const vault = await fac.predict(root, pub, ethers.ZeroHash);
        return json(res, 200, { vault, exists: (await provider.getCode(vault)) !== "0x" });
    }
    if (req.method === "POST" && path === "/api/deploy") {
        const b = await body(req);
        const rb = await provider.getBalance(relayer.address);
        if (rb < ethers.parseEther("0.0005")) return json(res, 400, { error: `The relayer is out of gas (${fmt(rb, 5)} BNB). Try again later.` });
        if (creating.has(ip)) return json(res, 409, { error: "Your vault is already being created." });
        if (!capOk(ip)) return json(res, 429, { error: "Too many new vaults right now. Try again later." });
        creating.add(ip);
        try { return json(res, 200, await engine.deployPublic(String(b.root), String(b.pubSeed))); } finally { creating.delete(ip); }
    }
    if (path === "/api/vault") {
        const vault = ethers.getAddress(String(q.get("addr") || "").toLowerCase());
        if (!(await isVault(vault))) return json(res, 404, { error: "That address is not a QVault." });
        const v = new ethers.Contract(vault, ["function nextLeaf() view returns (uint32)", "function epoch() view returns (uint32)", "function root() view returns (bytes32)", "function keysLeft() view returns (uint256)"], provider);
        const [bal, nextLeaf, epoch, root, keysLeft] = await Promise.all([provider.getBalance(vault), v.nextLeaf(), v.epoch(), v.root(), v.keysLeft()]);
        return json(res, 200, { vault, bal: fmt(bal), balWei: bal, nextLeaf: Number(nextLeaf), epoch: Number(epoch), root, keysLeft: Number(keysLeft), positions: indexHoldings(vault, INDEX) });
    }
    if (path === "/api/relay-params") {
        const callGas = BigInt(Math.min(5_000_000, Math.max(21_000, Number(q.get("callGas")) || 100_000)));
        return json(res, 200, { ...engine.relayParams(callGas), callGas });
    }
    if (path === "/api/tokeninfo") {
        const ca = ethers.getAddress(String(q.get("ca") || "").toLowerCase());
        const holder = q.get("holder") ? ethers.getAddress(String(q.get("holder")).toLowerCase()) : null;
        const info = await tokenInfo(provider, ca, holder);
        return json(res, 200, { ca, name: info.name, symbol: info.symbol, decimals: info.decimals, bal: info.bal });
    }
    if (req.method === "POST" && path === "/api/relay") {   // a signed action from the browser → simulate → broadcast
        if (!hit(`relay:${ip}`, 30, 600)) return json(res, 429, { error: "Too many actions. Wait a few minutes." });
        const b = await body(req);
        if (!Array.isArray(b.sig) || b.sig.length !== 67 || !Array.isArray(b.proof) || b.proof.length !== 10) return json(res, 400, { error: "bad signature" });
        return json(res, 200, await engine.relaySigned(String(b.vault), b.action || {}, b.sig, b.proof));
    }
    return json(res, 404, { error: "not found" });
}

/* ── token logos ──
   Source: the launch logo in the token index (four.meme / Flap), else Trust Wallet's public asset list (USDT, CAKE…).
   Every fetch goes through the image proxy in QV_IMG_PROXY (https only, no private hosts, image/* only, size-capped),
   then is cached on disk here. Without a proxy, logos are off. Served same-origin so the CSP can stay img-src 'self'. */
const LOGO_DIR = `${LOCAL}/logos`; mkdirSync(LOGO_DIR, { recursive: true });
const IMG_PROXY = process.env.QV_IMG_PROXY || "";
const LOGO_TYPES = /^image\/(png|jpeg|webp|gif|avif)$/;   // no SVG: it can carry script
const logoMiss = new Map(), logoBusy = new Map();
async function fetchLogo(addr) {
    const lower = addr.toLowerCase();
    const file = `${LOGO_DIR}/${lower}`;
    if (existsSync(`${file}.ct`)) return { ct: readFileSync(`${file}.ct`, "utf8"), buf: readFileSync(`${file}.img`) };
    if (!IMG_PROXY || (logoMiss.get(lower) || 0) > Date.now() - 3600_000) return null;
    const sources = [indexLogo(lower, INDEX), `https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/smartchain/assets/${ethers.getAddress(lower)}/logo.png`].filter(Boolean);
    for (const src of sources) {
        try {
            const r = await fetch(IMG_PROXY + encodeURIComponent(src), { signal: AbortSignal.timeout(15000) });
            const ct = String(r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
            if (!r.ok || !LOGO_TYPES.test(ct)) continue;
            const buf = Buffer.from(await r.arrayBuffer());
            if (!buf.length || buf.length > 3 * 1024 * 1024) continue;
            writeFileSync(`${file}.img`, buf); writeFileSync(`${file}.ct`, ct);
            return { ct, buf };
        } catch { /* next source */ }
    }
    logoMiss.set(lower, Date.now());
    return null;
}
async function serveLogo(res, addr) {
    const lower = addr.toLowerCase();
    if (!logoBusy.has(lower)) logoBusy.set(lower, fetchLogo(lower).finally(() => logoBusy.delete(lower)));
    const logo = await logoBusy.get(lower);
    if (!logo) { res.writeHead(404, { "cache-control": "public, max-age=3600" }); return res.end(); }
    res.writeHead(200, { "content-type": logo.ct, "cache-control": "public, max-age=604800", "x-content-type-options": "nosniff",
        // a logo is untrusted content: even opened directly, an SVG can't run script here
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
    res.end(logo.buf);
}

// browser signer: js/qvault.mjs with its bare imports pointed at files served from here (no CDN)
const NM = new URL("../node_modules/", import.meta.url).pathname;
const STATIC = {
    "/vendor/ethers.min.js": () => readFileSync(`${NM}ethers/dist/ethers.min.js`, "utf8"),
    "/js/qvault.mjs": () => readFileSync(`${ROOT}js/qvault.mjs`, "utf8").replace('from "@noble/hashes/sha3"', 'from "/vendor/noble/sha3.js"').replace('from "ethers"', 'from "/vendor/ethers.min.js"'),
    "/js/worker.mjs": () => readFileSync(new URL("./worker.mjs", import.meta.url), "utf8"),
};
for (const f of ["sha3.js", "_u64.js", "utils.js", "crypto.js"]) STATIC[`/vendor/noble/${f}`] = () => readFileSync(`${NM}@noble/hashes/esm/${f}`, "utf8").replace(/from ['"]@noble\/hashes\/crypto['"]/, 'from "./crypto.js"');
const staticCache = new Map();

const page = () => readFileSync(new URL("./index.html", import.meta.url), "utf8");
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
        // extension builds for testing (load unpacked / developer mode) until the store listings are live
        const dl = url.pathname.match(/^\/download\/(quantum-vault-(?:chromium|firefox)-\d+\.\d+\.\d+\.zip)$/);
        if (dl) {
            const f = `${ROOT}extension/dist/${dl[1]}`;
            if (!existsSync(f)) { res.writeHead(404); return res.end("not found"); }
            res.writeHead(200, { "content-type": "application/zip", "content-disposition": `attachment; filename="${dl[1]}"`, "cache-control": "no-store" });
            return res.end(readFileSync(f));
        }
        const lm = url.pathname.match(/^\/api\/logo\/(0x[0-9a-fA-F]{40})$/);
        if (lm) return await serveLogo(res, lm[1]);
        if (STATIC[url.pathname]) {
            if (!staticCache.has(url.pathname)) staticCache.set(url.pathname, STATIC[url.pathname]());
            res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300" });
            return res.end(staticCache.get(url.pathname));
        }
        const im = url.pathname.match(/^\/img\/([a-z0-9-]+\.png)$/);
        if (im) {
            const f = new URL(`./img/${im[1]}`, import.meta.url).pathname;
            if (!existsSync(f)) { res.writeHead(404); return res.end(); }
            res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400" });
            return res.end(readFileSync(f));
        }
        if (["/", "/index.html", "/app", "/how", "/security", "/stats", "/docs", "/extension", "/privacy"].includes(url.pathname)) { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); return res.end(page()); }
        const rm = url.pathname.match(/^\/rpc\/([a-z]+)$/);
        if (rm) {   // JSON-RPC proxy for the networks set with QV_RPC_<KEY>: read calls and raw transactions, open to any origin
            const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" };
            if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
            if (!mc || req.method !== "POST") { res.writeHead(404, cors); return res.end(); }
            const out = await mc.proxy(rm[1], await body(req), ipOf(req));
            res.writeHead(200, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
            return res.end(JSON.stringify(out));
        }
        if (url.pathname.startsWith("/api/")) return await api(url.pathname, req, res, url.searchParams);
        res.writeHead(404); res.end("not found");
    } catch (e) {
        console.log("[api]", url.pathname, e.shortMessage || e.message);
        json(res, e.status || 500, { error: String(e.shortMessage || e.message).slice(0, 300) });
    }
});

for (let i = 0; ; i++) {
    try { await provider.getBlockNumber(); break; } catch { if (i > 120) throw new Error(`chain RPC ${CHAIN} is not reachable`); await new Promise((r) => setTimeout(r, 1000)); }
}
engine = mkEngine();
if (MAINNET) {
    if ((await provider.getCode(factoryAddr)) === "0x") throw new Error(`no factory at ${factoryAddr} on BSC`);
} else {
    await ensureChain();
    setInterval(() => ensureChain().catch((e) => console.log("[local] ensureChain:", e.message)), 30_000);
}
server.listen(PORT, HOST, () => console.log(`QVault ${MODE.toUpperCase()} on http://${HOST}:${PORT} · chain ${CHAIN} · factory ${factoryAddr} · relayer ${relayer.address}`));

if (process.env.QV_BOT_TOKEN) {   // the Telegram bot, on the same chain and database (QV_ALLOWED limits it to listed users unless QV_PUBLIC=1)
    const { default: TelegramBot } = await import("node-telegram-bot-api");
    engine.markBackedUp = (uid) => store.markBackedUp(uid);
    const faucet = MAINNET ? null : async (vault) => { const b = await provider.getBalance(vault); await provider.send("anvil_setBalance", [vault, "0x" + (b + ethers.parseEther("1")).toString(16)]); };
    const tg = new TelegramBot(process.env.QV_BOT_TOKEN, { polling: { interval: 1000, params: { timeout: 10, allowed_updates: ["message", "callback_query"] } }, request: { agentOptions: { keepAlive: true, family: 4 }, timeout: 30000 } });
    tg.on("polling_error", (e) => console.log("[tg] polling:", e.code, String(e.message).slice(0, 160)));
    startQVaultBot({ bot: tg, engine, provider, indexPath: INDEX, local: !MAINNET, faucet, docsUrl: process.env.QV_DOCS_URL || `${PUBLIC_URL}/how`,
        allowed: PUBLIC ? null : String(process.env.QV_ALLOWED || "").split(",").map((x) => x.trim()).filter(Boolean),
        siteUrl: `${PUBLIC_URL}/app` });
    tg.getMe().then((me) => { BOT_NAME = me.username; console.log(`Telegram @${me.username} (${MODE}, ${PUBLIC ? "public" : `allowed: ${process.env.QV_ALLOWED || "nobody"}`}) · web ${PUBLIC_URL}`); }).catch((e) => console.log("[tg] getMe:", e.message));
}
