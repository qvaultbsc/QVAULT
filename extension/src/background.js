// Quantum Vault background worker: holds the unlocked seed in session storage, signs, and relays.
//   - Popup requests (create / import / unlock / send / switch vault or network …) from popup.js.
//   - dApp requests from the page provider (inpage.js → content.js → here).
// Nothing secret leaves the device: the server only ever sees public key-tree roots and finished signatures.
//
// Wallet storage: a wallet key K (random 32 bytes) is encrypted with the password (PBKDF2-SHA256, AES-256-GCM),
// and each vault's seed is encrypted with K. While unlocked, K and the active seed live in storage.session only.
//
// Two kinds of vault:
//   - multichain (0.2.0+): one address on every network in lib/chains.mjs. The address commits to a master key
//     tree; each network runs the vault on its own key tree, activated by one master signature the first time
//     the vault sends anything there. Receiving works before that.
//   - classic (0.1.x): BNB Chain only, from the first factory. Kept working exactly as before.
import { newSeed, seedToWords, wordsToSeed, buildTree, serializeTree, deserializeTree, pubSeedFor, KeyState, callAction, rotateAction,
    masterSeedOf, chainSeedOf, multichainVaultAddress, signActivation, activationDigest, masterLeafOf } from "./lib/qvault.mjs";
import { CHAINS, chainById, DEFAULT_CHAIN } from "./lib/chains.mjs";
import { getBytes, hexlify, getAddress, isAddress, Interface, Wallet, keccak256 } from "./vendor/ethers.min.js";

const API = "https://qvault.finance";
// multichain factory and its QVault implementation: the same addresses on every network
const MC_FACTORY = "0xF17a7875F0F64DC77986C7d49046B4F8D43759B3";
const MC_IMPL = "0xB04C5E22AE88D60756c8b3f65CBc9874473EE8F5";
// classic vaults (BNB Chain only)
const FACTORY = "0xB3b10C681d3a188eDBd6b8104D865d730958AAd5";
const SALT = "0x" + "00".repeat(32);
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", USDT = "0x55d398326f99059fF775485246999027B3197955", ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const VAULT_IF = new Interface([
    "function execute((uint8 kind,(address target,uint256 value,bytes data)[] calls,bytes32 newRoot,bytes32 newPubSeed,uint256 relayerFee,uint256 callGas,uint32 leaf,uint64 deadline) a, bytes32[67] sig, bytes32[10] proof) returns (bool ok, bytes result)",
    "function nextLeaf() view returns (uint32)", "function epoch() view returns (uint32)", "function root() view returns (bytes32)", "function keysLeft() view returns (uint256)",
    "event Executed(uint32 indexed epoch, uint32 indexed leaf, uint256 calls)", "event Rotated(uint32 indexed epoch, bytes32 root, bytes32 pubSeed)",
]);
const FACTORY_IF = new Interface(["function create(bytes32 root, bytes32 pubSeed, bytes32 salt) payable returns (address)", "function predict(bytes32 root, bytes32 pubSeed, bytes32 salt) view returns (address)"]);
const MC_FACTORY_IF = new Interface(["function create((bytes32 masterRoot,bytes32 masterPubSeed,bytes32 salt,bytes32 root,bytes32 pubSeed,uint32 leaf) a, bytes32[67] sig, bytes32[10] proof) returns (address)"]);
const ERC20_IF = new Interface(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"]);
const ROUTER_IF = new Interface(["function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])"]);
const ROTATE_AT = 8;                 // keys left before switching to a fresh set
const MAX_VAULTS = 10;
const MAX_TOKENS = 30;               // imported tokens per vault and network
const local = chrome.storage.local, session = chrome.storage.session;

/* ── small helpers ── */
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const normWords = (w) => String(w || "").toLowerCase().trim().replace(/\s+/g, " ");
const offline = (msg) => Object.assign(new Error(msg || "qvault.finance is unreachable."), { offline: true });
const hex = (n) => "0x" + BigInt(n).toString(16);
const sameAddr = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
function fmtUnits(v, dec, d = 6) { const s = BigInt(v).toString().padStart(dec + 1, "0"); const i = s.slice(0, -dec) || "0"; const f = s.slice(-dec).replace(/0+$/, "").slice(0, d); return f ? `${i}.${f}` : i; }
const getLocal = async (k) => (await local.get(k))[k];
const toWire = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
const fromWire = (a) => ({ ...a, calls: a.calls.map((c) => ({ ...c, value: BigInt(c.value) })), relayerFee: BigInt(a.relayerFee), callGas: BigInt(a.callGas), deadline: BigInt(a.deadline) });

async function api(path, body) {
    let r;
    const go = () => fetch(API + path, { signal: AbortSignal.timeout(body ? 180_000 : 15_000), ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    try { r = await go(); }
    catch (e) {
        if (!body || e?.name === "TimeoutError") throw offline();
        try { await new Promise((ok) => setTimeout(ok, 800)); r = await go(); } catch { throw offline(); }   // the same request once more: relays are idempotent
    }
    if (r.status >= 500 && r.status !== 503) throw offline();
    const j = await r.json().catch(() => { throw offline(); });
    if (!r.ok || j.error) throw new Error(j.error || r.statusText);
    return j;
}

/* ── networks ── */
const chainOf = (id) => { const c = chainById(id); if (!c) throw new Error("Unsupported network."); return c; };
const rpcsOf = (c) => (c.proxied ? [`${API}/rpc/${c.key}`, ...c.rpcs] : c.rpcs);
async function activeChainId() { const id = Number(await getLocal("chainId")); return chainById(id) ? id : DEFAULT_CHAIN; }
/** JSON-RPC on one network, trying the next endpoint if one is down (not if the call itself fails) */
async function rpc(chainId, method, params = []) {
    const c = chainOf(chainId);
    let last;
    for (const url of rpcsOf(c)) {
        let j;
        try { j = await (await fetch(url, { method: "POST", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); }
        catch (e) { last = e; continue; }
        if (j.error) throw Object.assign(new Error(j.error.message || "RPC error"), { code: j.error.code, data: j.error.data });
        return j.result;
    }
    throw new Error(`${c.name} is unreachable right now: ${last?.message || "no endpoint"}`);
}
const call = async (chainId, to, iface, fn, args = []) => iface.decodeFunctionResult(fn, await rpc(chainId, "eth_call", [{ to, data: iface.encodeFunctionData(fn, args) }, "latest"]));
async function gasPriceDirect(chainId) {
    const c = chainOf(chainId);
    let g = (BigInt(await rpc(chainId, "eth_gasPrice")) * 120n) / 100n;
    const floor = BigInt(Math.round((c.minGasGwei || 0) * 1e9));
    if (chainId === 56 && g < 100_000_000n) g = 100_000_000n;   // classic relayer floor (0.1 gwei)
    return g > floor ? g : floor;
}

/* ── the active vault and network ── */
async function vaultList() { return (await getLocal("vaults")) || []; }
async function wallet() { return (await local.get(["vault", "settings"])); }   // vault = the active vault
/** what the active vault is, on which network, and where its local data lives */
async function ctxFor(vault, chainId) {
    const entry = (await vaultList()).find((x) => sameAddr(x.vault, vault)) || { vault, kind: "classic" };
    const multi = entry.kind === "multi";
    const lv = vault.toLowerCase();
    if (!multi && chainId !== 56) return { vault, multi, chainId, c: chainOf(chainId), unsupported: true };
    return {
        vault, multi, chainId, c: chainOf(chainId),
        keysKey: multi ? `keys:${lv}:${chainId}` : `keys:${lv}`,
        treeKey: (epoch) => (multi ? `tree:${lv}:${chainId}:${epoch}` : `tree:${lv}:${epoch}`),
        actKey: multi ? `activity:${lv}:${chainId}` : `activity:${lv}`,
        tokensKey: `tokens:${lv}:${chainId}`,
        seedFor: (seed) => (multi ? chainSeedOf(seed, chainId) : seed),
    };
}
async function activeCtx() { const { vault } = await wallet(); if (!vault) throw new Error("Set up Quantum Vault first."); return ctxFor(vault, await activeChainId()); }
const classicOnly = (ctx) => new Error(`This is a classic vault: it works on BNB Chain only. To use ${ctx.c.name}, create or import a multichain vault (+ Add vault).`);

/* ── reads that work with or without qvault.finance ── */
async function vaultState(ctx) {
    if (!ctx.multi) {
        try { return { exists: true, ...(await api(`/api/vault?addr=${ctx.vault}`)) }; }
        catch (e) { if (!e.offline) throw e; return { ...(await directState(ctx)), positions: [], direct: true }; }
    }
    try { return await api(`/api/mc/vault?chain=${ctx.chainId}&addr=${ctx.vault}`); }
    catch (e) { if (!e.offline) throw e; return { ...(await directState(ctx)), positions: [], direct: true }; }
}
async function directState(ctx) {
    const [code, bal] = await Promise.all([rpc(ctx.chainId, "eth_getCode", [ctx.vault, "latest"]), rpc(ctx.chainId, "eth_getBalance", [ctx.vault, "latest"])]);
    if (code === "0x") return { vault: ctx.vault, exists: false, nextLeaf: 0, epoch: 0, root: null, keysLeft: 1023, balWei: BigInt(bal).toString() };
    const [[nextLeaf], [epoch], [root], [keysLeft]] = await Promise.all(["nextLeaf", "epoch", "root", "keysLeft"].map((f) => call(ctx.chainId, ctx.vault, VAULT_IF, f)));
    return { vault: ctx.vault, exists: true, nextLeaf: Number(nextLeaf), epoch: Number(epoch), root, keysLeft: Number(keysLeft), balWei: BigInt(bal).toString() };
}
/** the network fee a signed action pays the relayer (activation included on a network's first send) */
async function relayParams(ctx, callGas, activate = false) {
    if (!ctx.multi) {
        try { return await api(`/api/relay-params?callGas=${callGas}`); }
        catch (e) { if (!e.offline) throw e; const gp = await gasPriceDirect(56); return { gasPrice: String(gp), relayerFee: String((450_000n + BigInt(callGas) / 2n) * gp), direct: true }; }
    }
    try { return await api(`/api/mc/params?chain=${ctx.chainId}&callGas=${callGas}&activate=${activate ? 1 : 0}`); }
    catch (e) {
        if (!e.offline) throw e;
        const gp = await gasPriceDirect(ctx.chainId);   // the same formula as the server's
        let gas = 450_000n + BigInt(callGas) / 2n + (activate ? 350_000n : 0n);
        if (ctx.c.nitro) gas += 600_000n * (activate ? 2n : 1n);
        const relayerFee = gas * gp + (ctx.c.opStack ? 20_000_000_000_000n * (activate ? 2n : 1n) : 0n);
        return { gasPrice: String(gp), relayerFee: String(relayerFee), direct: true };
    }
}
let PX = { at: 0, map: {} };
async function prices() {
    if (Date.now() - PX.at < 60_000) return PX.map;
    try { PX = { at: Date.now(), map: await api("/api/mc/prices") }; }
    catch {
        try { const [out] = await call(56, ROUTER, ROUTER_IF, "getAmountsOut", [10n ** 18n, [WBNB, USDT]]); PX = { at: Date.now(), map: { 56: Number(out[1]) / 1e18 } }; } catch { /* no prices */ }
    }
    return PX.map;
}
async function tokenInfo(ctx, ca) {
    if (!ctx.multi || ctx.chainId === 56) {
        try { return await api(`/api/tokeninfo?ca=${ca}&holder=${ctx.vault}`); } catch (e) { if (!e.offline && !ctx.multi) throw e; }
    }
    const [[symbol], [name], [decimals], [bal]] = await Promise.all([call(ctx.chainId, ca, ERC20_IF, "symbol").catch(() => ["?"]), call(ctx.chainId, ca, ERC20_IF, "name").catch(() => [""]),
        call(ctx.chainId, ca, ERC20_IF, "decimals").catch(() => [18n]), call(ctx.chainId, ca, ERC20_IF, "balanceOf", [ctx.vault])]);
    return { ca: getAddress(ca), symbol, name, decimals: Number(decimals), bal: String(bal) };
}
/** tokens the user added on this network (any network) with their balances */
async function importedTokens(ctx) {
    const list = (await getLocal(ctx.tokensKey)) || [];
    const out = await Promise.all(list.map(async (t) => {
        try { const [[bal]] = await Promise.all([call(ctx.chainId, t.ca, ERC20_IF, "balanceOf", [ctx.vault])]); return { token: t.ca, symbol: t.symbol, name: t.name, decimals: t.decimals, balWei: String(bal), amt: Number(fmtUnits(bal, t.decimals, 8)), imported: true }; }
        catch { return { token: t.ca, symbol: t.symbol, name: t.name, decimals: t.decimals, balWei: null, amt: 0, imported: true }; }
    }));
    return out;
}
async function addToken(ctx, ca) {
    if (!isAddress(ca)) throw new Error("Enter a token address (0x…).");
    ca = getAddress(ca);
    const list = (await getLocal(ctx.tokensKey)) || [];
    if (list.some((t) => sameAddr(t.ca, ca))) return {};
    if (list.length >= MAX_TOKENS) throw new Error(`Up to ${MAX_TOKENS} tokens per network.`);
    const t = await tokenInfo(ctx, ca);
    if (t.symbol === "?" && t.decimals === 18 && t.bal === "0") throw new Error("That address doesn't look like a token on " + ctx.c.name + ".");
    await local.set({ [ctx.tokensKey]: [...list, { ca, symbol: String(t.symbol).slice(0, 16), name: String(t.name || "").slice(0, 40), decimals: t.decimals }] });
    return {};
}

/* classic factory */
async function predictClassic(root, pubSeed) {
    try { return await api(`/api/predict?root=${root}&pubSeed=${pubSeed}`); }
    catch (e) { if (!e.offline) throw e; const [vault] = await call(56, FACTORY, FACTORY_IF, "predict", [root, pubSeed, SALT]); return { vault, exists: (await rpc(56, "eth_getCode", [vault, "latest"])) !== "0x" }; }
}

/* ── the gas wallet: a small regular wallet (same address on every network), used only when qvault.finance can't relay ── */
async function unlockedGasKey() { return (await session.get("gasKey")).gasKey || null; }
async function gasWalletAddress() { return (await getLocal("gasAddr")) || null; }
async function ensureGasWallet(password) {
    if (await getLocal("encGas")) return;
    const w = Wallet.createRandom();
    await local.set({ encGas: await encryptSeed(w.privateKey, password), gasAddr: w.address });
}
async function prepGas(password) { await ensureGasWallet(password); await session.set({ gasKey: await decryptSeed(await getLocal("encGas"), password) }); }
async function sweepGas() {
    const key = await unlockedGasKey(); if (!key) throw new Error("Unlock Quantum Vault first.");
    const ctx = await activeCtx();
    const w = new Wallet(key);
    const gp = await gasPriceDirect(ctx.chainId); const bal = BigInt(await rpc(ctx.chainId, "eth_getBalance", [w.address, "latest"]));
    const gasLimit = ctx.c.nitro ? 300_000n : 21_000n;   // Nitro counts L1 data in L2 gas
    const value = bal - gasLimit * gp * (ctx.c.opStack ? 2n : 1n);
    if (value <= 0n) throw new Error(`The gas wallet has no ${ctx.c.symbol} to move on ${ctx.c.name}.`);
    const raw = await w.signTransaction({ to: ctx.vault, value, gasLimit, gasPrice: gp, nonce: Number(BigInt(await rpc(ctx.chainId, "eth_getTransactionCount", [w.address, "pending"]))), chainId: ctx.chainId, type: 0 });
    await rpc(ctx.chainId, "eth_sendRawTransaction", [raw]);
    await logActivity(ctx, { ok: true, label: `Moved ${fmtUnits(value, 18)} ${ctx.c.symbol} from the gas wallet to the vault`, hash: keccak256(raw) });
    return { hash: keccak256(raw) };
}
async function sendFromGasWallet(chainId, to, data, gasLimit) {
    const c = chainOf(chainId);
    const key = await unlockedGasKey();
    if (!key) throw new Error("Unlock Quantum Vault first.");
    const w = new Wallet(key);
    const gp = await gasPriceDirect(chainId);
    try { const est = (BigInt(await rpc(chainId, "eth_estimateGas", [{ from: w.address, to, data }])) * 125n) / 100n; if (est > gasLimit) gasLimit = est; } catch { /* keep the default */ }
    const bal = BigInt(await rpc(chainId, "eth_getBalance", [w.address, "latest"]));
    if (bal < gasLimit * gp) throw new Error(`qvault.finance is unreachable, so your gas wallet sends instead. It needs ${fmtUnits(gasLimit * gp - bal, 18)} more ${c.symbol} on ${c.name}: send a little to ${w.address} (Settings shows it).`);
    try { await rpc(chainId, "eth_call", [{ from: w.address, to, data, gas: hex(gasLimit) }, "latest"]); }
    catch (e) { return { ok: false, simulatedOnly: true, reason: e.message }; }
    const nonce = Number(BigInt(await rpc(chainId, "eth_getTransactionCount", [w.address, "pending"])));
    const raw = await w.signTransaction({ to, data, gasLimit, gasPrice: gp, nonce, chainId, type: 0 });
    const hash = keccak256(raw);
    await rpc(chainId, "eth_sendRawTransaction", [raw]);
    for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const rc = await rpc(chainId, "eth_getTransactionReceipt", [hash]).catch(() => null);
        if (rc) return { ok: rc.status === "0x1", hash, logs: rc.logs, via: "your gas wallet", reason: rc.status === "0x1" ? null : "the transaction reverted" };
    }
    return { ok: false, hash, reason: "not confirmed yet: it may still land", via: "your gas wallet" };
}
/** submit a signed vault action from the gas wallet (after the activation, if this network needs one) */
async function selfRelay(ctx, action, sig, proof, act) {
    if (act && (await rpc(ctx.chainId, "eth_getCode", [ctx.vault, "latest"])) === "0x") {   // not activated yet (the server may have done it already)
        const r = await sendFromGasWallet(ctx.chainId, MC_FACTORY, MC_FACTORY_IF.encodeFunctionData("create", [act.activation, act.sig, act.proof]), 600_000n);
        if (!r.ok) return { ...r, ok: false, reason: "the activation failed: " + (r.reason || "transaction failed") };
    }
    const data = VAULT_IF.encodeFunctionData("execute", [action, sig, proof]);
    const gasLimit = 650_000n + (BigInt(action.callGas) * 65n) / 63n + (ctx.c.nitro ? 600_000n : 0n);
    try {
        const ret = await rpc(ctx.chainId, "eth_call", [{ from: (await gasWalletAddress()) || undefined, to: ctx.vault, data, gas: hex(gasLimit) }, "latest"]);
        const [ok, result] = VAULT_IF.decodeFunctionResult("execute", ret);
        if (!ok) return { ok: false, simulatedOnly: true, reason: "the transfer would fail: " + String(result).slice(0, 80) };
    } catch (e) { return { ok: false, simulatedOnly: true, reason: e.message }; }
    const r = await sendFromGasWallet(ctx.chainId, ctx.vault, data, gasLimit);
    if (r.ok) {   // the outer tx succeeded; check the vault really ran it
        const done = VAULT_IF.getEvent(Number(action.kind) === 1 ? "Rotated" : "Executed").topicHash;
        if (!(r.logs || []).some((l) => sameAddr(l.address, ctx.vault) && l.topics[0] === done)) return { ...r, ok: false, reason: "the vault rejected the action" };
    }
    return r;
}

/* ── password encryption ── */
async function keyFrom(password, salt, iterations) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function encryptSeed(seedHex, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12)), iterations = 600_000;
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyFrom(password, salt, iterations), getBytes(seedHex)));
    return { v: 1, iterations, salt: b64(salt), iv: b64(iv), ct: b64(ct) };
}
async function decryptSeed(enc, password) {
    try {
        const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(enc.iv) }, await keyFrom(password, unb64(enc.salt), enc.iterations), unb64(enc.ct));
        return hexlify(new Uint8Array(pt));
    } catch { throw new Error("Wrong password."); }
}

/* ── several vaults, one password (MetaMask style) ── */
async function unlockedSeed() {
    const { seed, until, seedVault } = await session.get(["seed", "until", "seedVault"]);
    if (!seed || !until || until < Date.now()) { if (seed) await lock(); return null; }
    const { vault } = await wallet();
    if (seedVault && vault && !sameAddr(seedVault, vault)) return null;   // switched vault: the seed belongs to another one
    return seed;
}
async function aesKey(kHex) { return crypto.subtle.importKey("raw", getBytes(kHex), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]); }
async function encK(kHex, seedHex) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { v: 1, iv: b64(iv), ct: b64(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(kHex), getBytes(seedHex)))) };
}
async function decK(kHex, enc) { return hexlify(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(enc.iv) }, await aesKey(kHex), unb64(enc.ct)))); }
async function sessionK() { const { K, until } = await session.get(["K", "until"]); return K && until && until > Date.now() ? K : null; }
/** the wallet key from the password; a 0.1.1 wallet (one password-encrypted seed) is converted on the way */
async function walletKey(password) {
    const keyring = await getLocal("keyring");
    if (keyring) return decryptSeed(keyring, password);
    const { enc, vault } = await local.get(["enc", "vault"]);
    if (!enc || !vault) throw new Error("Set up Quantum Vault first.");
    const seed = await decryptSeed(enc, password);   // throws "Wrong password."
    const K = hexlify(crypto.getRandomValues(new Uint8Array(32)));
    await local.set({ keyring: await encryptSeed(K, password), vaults: [{ vault, name: "Vault 1", kind: "classic", encK: await encK(K, seed) }] });
    await local.remove("enc");
    return K;
}
async function seedOf(K, vault) {
    const v = (await vaultList()).find((x) => sameAddr(x.vault, vault));
    if (!v) throw new Error("That vault is not on this device.");
    return decK(K, v.encK);
}
async function autoLockMinutes() { return (await getLocal("settings"))?.autoLock ?? 15; }
async function setUnlocked(seed, gasKey = null, K = null) {
    const until = Date.now() + (await autoLockMinutes()) * 60_000;
    const { vault } = await wallet();
    await session.set({ seed, until, seedVault: vault || null, ...(gasKey ? { gasKey } : {}), ...(K ? { K } : {}) });
    chrome.alarms.create("autolock", { when: until });
}
async function touch() { const seed = await unlockedSeed(); if (seed) await setUnlocked(seed); }
async function lock() { await session.remove(["seed", "until", "gasKey", "K", "seedVault"]); chrome.alarms.clear("autolock"); }
async function unlockWith(password) {
    const K = await walletKey(password);
    const { vault } = await wallet();
    const seed = await seedOf(K, vault);
    await ensureGasWallet(password);
    await setUnlocked(seed, await decryptSeed(await getLocal("encGas"), password), K);
}
async function switchTo(vault) {
    const v = (await vaultList()).find((x) => sameAddr(x.vault, vault));
    if (!v) throw new Error("That vault is not on this device.");
    await signing.catch(() => {});   // never in the middle of a signature
    await local.set({ vault: v.vault });
    const K = await sessionK();
    if (K) await setUnlocked(await decK(K, v.encK));
    for (const o of Object.keys(await sites())) broadcast("accountsChanged", [v.vault], o);
    return { vault: v.vault };
}
async function setChain(chainId) {
    const c = chainOf(chainId);
    if (c.id === (await activeChainId())) return { chainId: c.id };
    await signing.catch(() => {});
    await local.set({ chainId: c.id });
    broadcast("chainChanged", hex(c.id));
    return { chainId: c.id };
}
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "autolock") lock(); });

/* key trees: public hashes only, cached so signing takes milliseconds instead of seconds */
async function cachedTree(key, seed, epoch) {
    const h = await getLocal(key);
    if (h) { try { return deserializeTree(h, epoch, pubSeedFor(seed, epoch)); } catch { /* rebuild */ } }
    const t = buildTree(seed, epoch);
    await local.set({ [key]: hexlify(serializeTree(t)) });
    return t;
}
const treeFor = (ctx, epoch, seed) => cachedTree(ctx.treeKey(epoch), ctx.seedFor(seed), epoch);
const masterTreeFor = (vault, seed) => cachedTree(`mtree:${vault.toLowerCase()}`, masterSeedOf(seed), 0);
async function logActivity(ctx, entry) {
    const list = (await getLocal(ctx.actKey)) || [];
    list.unshift({ t: Date.now(), ...entry });
    await local.set({ [ctx.actKey]: list.slice(0, 100) });
}

/* ── create / import ── */
async function finishSetup(seed, password, vault, kind, extra = {}) {
    const list = await vaultList();
    if (list.some((x) => sameAddr(x.vault, vault))) { await local.set(extra); return switchTo(vault); }   // already here: just open it
    if (list.length >= MAX_VAULTS) throw new Error(`Quantum Vault holds up to ${MAX_VAULTS} vaults. Remove one first.`);
    let K = await sessionK();
    if (!K) {   // the very first vault: a new wallet key, sealed with the new password
        if (list.length || (await getLocal("keyring"))) throw new Error("Unlock Quantum Vault first.");
        K = hexlify(crypto.getRandomValues(new Uint8Array(32)));
        await local.set({ keyring: await encryptSeed(K, password) });
    }
    const names = new Set(list.map((x) => x.name)); let n = list.length + 1; while (names.has(`Vault ${n}`)) n++;
    await local.set({ vaults: [...list, { vault, name: kind === "classic" ? `Vault ${n} (BNB classic)` : `Vault ${n}`, kind, encK: await encK(K, seed) }], vault, ...extra });
    const gasKey = (await session.get("gasKey")).gasKey || null;
    await setUnlocked(seed, gasKey, K);
    for (const o of Object.keys(await sites())) broadcast("accountsChanged", [vault], o);
}
async function canAdd(password, extra = 0) {
    const list = await vaultList();
    if (!list.length && !(await getLocal("keyring"))) { if (String(password || "").length < 8) throw new Error("Use at least 8 characters."); return { first: true }; }
    if (!(await sessionK())) throw new Error("Unlock Quantum Vault first.");
    if (list.length + extra >= MAX_VAULTS) throw new Error(`Quantum Vault holds up to ${MAX_VAULTS} vaults. Remove one first.`);
    return { first: false };
}
/** the multichain address of a seed (its master tree is built once, ~6 s, then cached) */
async function multichainAddressOf(seed) {
    const m = buildTree(masterSeedOf(seed), 0);
    const vault = multichainVaultAddress(MC_FACTORY, MC_IMPL, m.root, m.pubSeed);
    await local.set({ [`mtree:${vault.toLowerCase()}`]: hexlify(serializeTree(m)) });
    return vault;
}
async function createConfirm(password) {
    const { pending } = await session.get("pending");
    if (!pending) throw new Error("Start again: the new words were not kept.");
    const { first } = await canAdd(password);
    if (first) await prepGas(password);
    const vault = await multichainAddressOf(pending);   // nothing to deploy: a network activates the vault on its first send
    await finishSetup(pending, password, vault, "multi");
    await session.remove("pending");
    return { vault };
}
async function importWords(words, password) {
    let seed;
    try { seed = hexlify(getBytes(wordsToSeed(normWords(words)))); } catch { throw new Error("Those are not 24 valid backup words."); }
    const { first } = await canAdd(password);
    if (first) await prepGas(password);
    const vault = await multichainAddressOf(seed);
    // the same words may also own a classic (BNB Chain only) vault from before: bring it along if it exists
    let classic = null;
    try {
        const t0 = buildTree(seed, 0);
        const p = await predictClassic(t0.root, t0.pubSeed);
        if (p.exists && !(await vaultList()).some((x) => sameAddr(x.vault, p.vault))) classic = { vault: p.vault, t0 };
    } catch { /* no classic vault, or BNB Chain unreachable */ }
    await finishSetup(seed, password, vault, "multi");
    if (classic && (await vaultList()).length < MAX_VAULTS) {
        await local.set({ [`tree:${classic.vault.toLowerCase()}:0`]: hexlify(serializeTree(classic.t0)) });
        await finishSetup(seed, password, classic.vault, "classic");
        await switchTo(vault);
        return { vault, classic: classic.vault };
    }
    return { vault };
}

/* ── signing + relaying ── */
let signing = Promise.resolve();   // one action at a time: keys are used strictly in order
function signAndRelay(build) { const run = signing.catch(() => {}).then(() => doSignAndRelay(build)); signing = run; return run; }
/** local record of which one-time keys are spent on this vault + network; a fresh device learns it from the chain */
async function keyState(ctx, v) {
    let st = await getLocal(ctx.keysKey);
    if (!st || st.epoch !== v.epoch) {
        st = { epoch: v.epoch, used: {} };
        for (let i = 0; i < v.nextLeaf; i++) st.used[`${v.epoch}:${i}`] = "spent";   // keys the chain already burned
    }
    return st;
}
/** the master signature that activates a multichain vault on ctx's network (never a second, different one) */
async function activationFor(ctx, seed) {
    const master = await masterTreeFor(ctx.vault, seed);
    const chainTree = await treeFor(ctx, 0, seed);
    const digest = activationDigest(ctx.chainId, ctx.vault, chainTree.root, chainTree.pubSeed);
    const rec = (await getLocal(`mact:${ctx.vault.toLowerCase()}`)) || {};
    if (rec[ctx.chainId] && rec[ctx.chainId] !== digest) throw new Error("This network's activation key was already used for something else. Contact support before going on.");
    await local.set({ [`mact:${ctx.vault.toLowerCase()}`]: { ...rec, [ctx.chainId]: digest } });   // recorded BEFORE it leaves
    return signActivation(seed, master, chainTree, ctx.chainId, ctx.vault);
}
/** hand one signed action to qvault.finance, or to the gas wallet when the server is unreachable */
async function deliver(ctx, p) {
    let r = null;
    if ((await getLocal("settings"))?.relay !== "own") {
        try {
            r = ctx.multi
                ? await api("/api/mc/relay", { chainId: ctx.chainId, vault: ctx.vault, action: p.wire, sig: p.sig, proof: p.proof, ...(p.act ? { activation: p.act.activation, actSig: p.act.sig, actProof: p.act.proof } : {}) })
                : await api("/api/relay", { vault: ctx.vault, action: p.wire, sig: p.sig, proof: p.proof });
        } catch (e) { if (!e.offline) throw Object.assign(e, { refused: true }); }
    }
    return r || selfRelay(ctx, p.action, p.sig, p.proof, p.act);
}
async function doSignAndRelay({ calls, callGas, label, origin = null, rotate = null, chainId = null }) {
    const seed = await unlockedSeed();
    if (!seed) throw new Error("Quantum Vault is locked.");
    const { vault } = await wallet();
    const ctx = await ctxFor(vault, chainId ?? (await activeChainId()));
    if (ctx.unsupported) throw classicOnly(ctx);
    const v = await vaultState(ctx);
    const activate = ctx.multi && !v.exists;
    if (activate && rotate) throw new Error("This vault is not active on this network yet.");
    const st = await keyState(ctx, v);
    // A one-time key signs only one thing. If the action it signed last time never reached the chain
    // (connection lost, gas wallet empty…), deliver THAT action now instead of signing a different one.
    const pendKey = `pend:${ctx.keysKey}`;
    const pend = await getLocal(pendKey);
    if (pend && (pend.epoch !== v.epoch || pend.leaf < v.nextLeaf)) await local.remove(pendKey);   // it landed (or was replaced by a rotation)
    else if (pend && pend.leaf === v.nextLeaf && st.used[`${v.epoch}:${v.nextLeaf}`] === pend.digest) {
        const p0 = { ...pend, action: fromWire(pend.wire) };
        const r0 = await deliver(ctx, p0);
        if (r0.ok || !r0.simulatedOnly) {
            if (r0.ok) { await local.remove(pendKey); await logActivity(ctx, { ok: true, label: pend.label || "Earlier transaction delivered", hash: r0.hash || null, key: pend.leaf + 1 }); }
            return { ...r0, ok: false, reason: r0.ok ? "Your previous transaction was still waiting and has now gone through. Check Activity, then try again." : `Your previous transaction is still waiting: ${r0.reason || "not confirmed yet"}. Try again in a minute.`, key: pend.leaf + 1, chainId: ctx.chainId };
        }
        // it would fail now (expired, or out of funds): it was never on-chain, so its key is still unused
        delete st.used[`${v.epoch}:${v.nextLeaf}`];
        await local.set({ [ctx.keysKey]: st }); await local.remove(pendKey);
    }
    const p = await relayParams(ctx, rotate ? 21000 : callGas, activate);
    const tree = await treeFor(ctx, v.epoch, seed);   // cached public tree: no 6-second rebuild per action
    const chainSeed = ctx.seedFor(seed);
    const ks = new KeyState(chainSeed, st, (e) => (e === v.epoch ? tree : null));
    if (v.exists && ks.tree.root.toLowerCase() !== String(v.root).toLowerCase()) throw new Error("The stored keys don't match this vault.");
    const relayerFee = BigInt(p.relayerFee);
    const action = rotate
        ? rotateAction({ nextTree: rotate, leaf: v.nextLeaf, relayerFee })
        : callAction({ calls, leaf: v.nextLeaf, deadline: BigInt(Math.floor(Date.now() / 1000) + 300), relayerFee, callGas: BigInt(callGas) });
    const fee = relayerFee + (rotate ? 0n : calls.reduce((a, c) => a + BigInt(c.value || 0), 0n));
    if (BigInt(v.balWei) < fee) throw new Error(`Not enough ${ctx.c.symbol} in the vault on ${ctx.c.name}: it needs ${fmtUnits(fee, 18)} ${ctx.c.symbol} including the network fee${activate ? " (and the one-time activation on this network)" : ""}.`);
    const act = activate ? await activationFor(ctx, seed) : null;
    const s = ks.sign(action, BigInt(ctx.chainId), vault);
    const wire = toWire(s.action);
    // the key is recorded as used, and the signed action kept, BEFORE the signature leaves
    await local.set({ [ctx.keysKey]: ks.state, [pendKey]: { leaf: action.leaf, epoch: v.epoch, digest: ks.state.used[`${v.epoch}:${action.leaf}`], wire, sig: s.sig, proof: s.proof, act, label } });
    let r;
    try { r = await deliver(ctx, { action: s.action, wire, sig: s.sig, proof: s.proof, act }); }
    catch (e) {
        if (e.refused) { ks.release(s.action, BigInt(ctx.chainId), vault); await local.set({ [ctx.keysKey]: ks.state }); await local.remove(pendKey); }   // refused before broadcast
        throw e;   // otherwise kept: the next try delivers this same action first
    }
    if (r.ok || r.simulatedOnly) await local.remove(pendKey);
    if (!r.ok && r.simulatedOnly) { ks.release(s.action, BigInt(ctx.chainId), vault); await local.set({ [ctx.keysKey]: ks.state }); }
    if ((r.activationHash || (act && r.ok)) && calls?.length) await logActivity(ctx, { ok: true, label: `Vault activated on ${ctx.c.name}`, hash: r.activationHash || null });
    await logActivity(ctx, { ok: r.ok, label: r.ok ? label : `Not sent: ${r.reason}`, hash: r.hash || null, origin, key: v.nextLeaf + 1 });
    await touch();
    if (r.ok && !rotate && v.keysLeft - 1 <= ROTATE_AT) maybeRotate(ctx.chainId).catch(() => {});
    return { ...r, key: v.nextLeaf + 1, chainId: ctx.chainId };
}
async function maybeRotate(chainId) {
    const seed = await unlockedSeed(); if (!seed) return;
    const { vault } = await wallet();
    const ctx = await ctxFor(vault, chainId);
    const v = await vaultState(ctx);
    if (!v.exists || v.keysLeft > ROTATE_AT) return;
    const next = await treeFor(ctx, v.epoch + 1, seed);
    const r = await signAndRelay({ rotate: next, label: "Switched to a fresh set of 1,023 keys", chainId });
    if (r.ok) await local.set({ [ctx.keysKey]: { epoch: v.epoch + 1, used: {} } });
}
const pad32 = (h) => h.replace(/^0x/, "").toLowerCase().padStart(64, "0");
async function send({ asset, to, amount }) {
    if (!isAddress(to)) throw new Error("Enter a valid 0x address to send to.");
    to = getAddress(to);
    const value = BigInt(amount);
    if (value <= 0n) throw new Error("Enter an amount above 0.");
    const ctx = await activeCtx();
    if (ctx.unsupported) throw classicOnly(ctx);
    if (asset === "native" || asset === "bnb") return signAndRelay({ calls: [{ target: to, value, data: "0x" }], callGas: 100000, label: `Sent ${fmtUnits(value, 18)} ${ctx.c.symbol} to ${short(to)}`, chainId: ctx.chainId });
    const t = await tokenInfo(ctx, asset);
    if (value > BigInt(t.bal)) throw new Error(`Not enough ${t.symbol}.`);
    return signAndRelay({ calls: [{ target: getAddress(asset), value: 0n, data: "0xa9059cbb" + pad32(to) + pad32(value.toString(16)) }], callGas: 200000,
        label: `Sent ${fmtUnits(value, t.decimals)} ${t.symbol} to ${short(to)}`, chainId: ctx.chainId });
}

/* ── dApps (EIP-1193 provider in inpage.js) ── */
const READ_METHODS = new Set(["eth_blockNumber", "eth_call", "eth_getBalance", "eth_estimateGas", "eth_gasPrice", "eth_getTransactionReceipt",
    "eth_getTransactionByHash", "eth_getCode", "eth_getLogs", "eth_feeHistory", "eth_maxPriorityFeePerGas", "eth_getBlockByNumber",
    "eth_getBlockByHash", "eth_getTransactionCount", "eth_getStorageAt"]);
const PENDING = Symbol("pending");   // the answer comes later, from the approval window
const rpcError = (code, message) => Object.assign(new Error(message), { code });
async function sites() { return (await getLocal("sites")) || {}; }
async function openApproval(req) {
    const id = crypto.randomUUID();
    await session.set({ [`req:${id}`]: req });
    await chrome.windows.create({ url: `popup.html#approve=${id}`, type: "popup", width: 380, height: 640 });
    return id;
}
async function dappRequest({ method, params = [] }, origin, tabId, reqId) {
    const { vault } = await wallet();
    const chainId = await activeChainId();
    if (method === "eth_chainId") return hex(chainId);
    if (method === "net_version") return String(chainId);
    if (method === "eth_accounts") return vault && (await sites())[origin] ? [vault] : [];
    if (method === "eth_requestAccounts") {
        if (!vault) throw rpcError(4100, "Set up Quantum Vault first: open the extension.");
        if ((await sites())[origin]) return [vault];
        await openApproval({ kind: "connect", origin, tabId, reqId }); return PENDING;
    }
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") {
        const want = chainById(parseInt(String(params?.[0]?.chainId || ""), 16));
        if (!want) throw rpcError(4902, "Quantum Vault doesn't support that network.");
        if (vault) { const ctx = await ctxFor(vault, want.id); if (ctx.unsupported) throw rpcError(4902, `This vault works on BNB Chain only.`); }
        await setChain(want.id);
        return null;
    }
    if (method === "wallet_getPermissions" || method === "wallet_requestPermissions") return (await sites())[origin] ? [{ parentCapability: "eth_accounts" }] : [];
    if (method === "eth_sendTransaction") {
        if (!vault || !(await sites())[origin]) throw rpcError(4100, "Connect this site to Quantum Vault first.");
        const ctx = await ctxFor(vault, chainId);
        if (ctx.unsupported) throw rpcError(4901, "This vault works on BNB Chain only.");
        const tx = params?.[0] || {};
        if (!tx.to) throw rpcError(4200, "Quantum Vault can't deploy contracts from a dApp.");
        if (tx.chainId && Number(tx.chainId) !== chainId) throw rpcError(4901, "That transaction is for another network.");
        await openApproval({ kind: "tx", origin, tabId, reqId, chainId, tx: { to: getAddress(tx.to), value: tx.value || "0x0", data: tx.data || tx.input || "0x" } });
        return PENDING;
    }
    if (/^(personal_sign|eth_sign|eth_signTypedData)/.test(method)) throw rpcError(4200, "Quantum Vault can't sign messages yet. Transactions work.");
    if (READ_METHODS.has(method)) return rpc(chainId, method, params);
    throw rpcError(4200, `Quantum Vault doesn't support ${method}.`);
}
async function finishRequest(id, result, error) {
    const k = `req:${id}`; const req = (await session.get(k))[k];
    if (!req) return;
    await session.remove(k);
    chrome.tabs.sendMessage(req.tabId, { type: "qvault-result", reqId: req.reqId, result, error }).catch(() => {});
    if (req.kind === "connect" && !error) broadcast("accountsChanged", [result[0]], req.origin);
}
async function broadcast(event, data, onlyOrigin = null) {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) if (t.id) chrome.tabs.sendMessage(t.id, { type: "qvault-event", event, data, onlyOrigin }).catch(() => {});
}
async function dappCallGas(chainId, vault, tx) {
    try { return Math.min(5_000_000, Math.ceil(Number(BigInt(await rpc(chainId, "eth_estimateGas", [{ from: vault, to: tx.to, value: tx.value, data: tx.data }]))) * 1.3) + 50_000); }
    catch { return 1_500_000; }
}
async function approve(id) {
    const k = `req:${id}`; const req = (await session.get(k))[k];
    if (!req) throw new Error("This request has expired.");
    const { vault } = await wallet();
    if (req.kind === "connect") {
        await local.set({ sites: { ...(await sites()), [req.origin]: { at: Date.now() } } });
        await finishRequest(id, [vault]);
        return { ok: true };
    }
    const chainId = req.chainId ?? 56;
    const callGas = await dappCallGas(chainId, vault, req.tx);
    const c = chainOf(chainId);
    const r = await signAndRelay({ calls: [{ target: req.tx.to, value: BigInt(req.tx.value), data: req.tx.data }], callGas, label: `dApp transaction on ${req.origin.replace(/^https?:\/\//, "")}`, origin: req.origin, chainId });
    if (r.ok) await finishRequest(id, r.hash);
    else await finishRequest(id, null, { code: 4001, message: r.reason || `Not sent on ${c.name}` });
    return r;
}

/* ── message router ── */
const chainView = (c) => ({ id: c.id, key: c.key, name: c.name, symbol: c.symbol, explorer: c.explorer });
/* ── per-network status, and activation ahead of the first send (paid by the vault on that network) ── */
async function netStatus() {
    const { vault } = await wallet();
    const entry = (await vaultList()).find((x) => sameAddr(x.vault, vault));
    if (!vault || entry?.kind !== "multi") return null;
    const out = {};
    try {
        for (const x of (await api(`/api/mc/status?addr=${vault}`)).chains) if (!x.error) out[x.chainId] = { exists: x.exists, balWei: x.balWei };
    } catch { /* an older server or none: read the networks directly */ }
    await Promise.all(CHAINS.filter((c) => !out[c.id]).map(async (c) => {   // what the server didn't answer, straight from the network
        try { const st = await directState(await ctxFor(vault, c.id)); out[c.id] = { exists: st.exists, balWei: st.balWei }; } catch { /* unreachable: no status */ }
    }));
    return out;
}
/** what activating on a network costs, and whether the vault there can pay it */
async function activationQuote(chainId) {
    const { vault } = await wallet();
    const ctx = await ctxFor(vault, chainId);
    if (!ctx.multi) throw classicOnly(ctx);
    const v = await vaultState(ctx);
    if (v.exists) return { chainId, active: true };
    const fee = BigInt((await relayParams(ctx, 21000, true)).relayerFee);
    return { chainId, active: false, fee: String(fee), balWei: String(v.balWei), enough: BigInt(v.balWei) >= fee };
}
async function activateOn(chainId) {
    const q = await activationQuote(chainId);
    if (q.active) return { ok: true, already: true, chainId };
    if (!q.enough) throw new Error(`Not enough ${chainOf(chainId).symbol} in the vault on ${chainOf(chainId).name} to pay the activation.`);
    return signAndRelay({ calls: [], callGas: 21000, label: `Vault activated on ${chainOf(chainId).name}`, chainId });
}
/** activate on every network where the vault holds enough to pay for it, one after another; progress in session "actJob" */
async function activateAll() {
    const st = (await netStatus()) || {};
    const todo = CHAINS.filter((c) => st[c.id] && !st[c.id].exists && BigInt(st[c.id].balWei || 0) > 0n).map((c) => c.id);
    const job = { running: true, todo, done: [], failed: [], at: Date.now() };
    await session.set({ actJob: job });
    for (const id of todo) {
        try {
            const r = await activateOn(id);
            (r.ok ? job.done : job.failed).push({ chainId: id, reason: r.ok ? null : r.reason || "not activated", hash: r.activationHash || r.hash || null });
        } catch (e) { job.failed.push({ chainId: id, reason: e.message }); }
        await session.set({ actJob: job });
    }
    job.running = false; await session.set({ actJob: job });
    return job;
}

const handlers = {
    async state() {
        const w = await wallet();
        const list = await vaultList();
        const vaults = list.length ? list.map((x) => ({ vault: x.vault, name: x.name, kind: x.kind === "multi" ? "multi" : "classic" })) : w.vault ? [{ vault: w.vault, name: "Vault 1", kind: "classic" }] : [];
        const cur = vaults.find((x) => sameAddr(x.vault, w.vault));
        const chainId = await activeChainId();
        return { hasVault: !!w.vault, vault: w.vault || null, name: cur?.name || "Vault 1", kind: cur?.kind || "classic", vaults, max: MAX_VAULTS,
            chain: chainView(chainOf(chainId)), chains: CHAINS.map(chainView),
            locked: !(await unlockedSeed()), autoLock: await autoLockMinutes(), hasPending: !!(await session.get("pending")).pending };
    },
    async switchVault({ vault }) { return switchTo(vault); },
    async setChain({ chainId }) { return setChain(Number(chainId)); },
    async netStatus() { return netStatus(); },
    async activationQuote({ chainId }) { return activationQuote(Number(chainId)); },
    async activate({ chainId }) { return activateOn(Number(chainId)); },
    async activateAll() { return activateAll(); },
    async actJob() { return (await session.get("actJob")).actJob || null; },
    async renameVault({ vault, name }) {
        const n = String(name || "").trim().slice(0, 24); if (!n) throw new Error("Enter a name.");
        const list = await vaultList(); const v = list.find((x) => sameAddr(x.vault, vault)); if (!v) throw new Error("That vault is not on this device.");
        v.name = n; await local.set({ vaults: list }); return {};
    },
    /** each vault's native balance on the active network (classic vaults: BNB Chain only) */
    async vaultBalances() {
        const list = await vaultList(); const chainId = await activeChainId(); const out = {};
        await Promise.all(list.map(async (x) => {
            if (x.kind !== "multi" && chainId !== 56) { out[x.vault.toLowerCase()] = null; return; }
            out[x.vault.toLowerCase()] = String(BigInt(await rpc(chainId, "eth_getBalance", [x.vault, "latest"]).catch(() => "0x0")));
        }));
        return out;
    },
    /** remove ONE vault from this device; the last one removes everything */
    async removeVault({ vault, password }) {
        await walletKey(password);
        const list = await vaultList();
        if (list.length <= 1) { await lock(); await local.clear(); broadcast("accountsChanged", []); return { left: 0 }; }
        const rest = list.filter((x) => !sameAddr(x.vault, vault));
        const lv = vault.toLowerCase();
        const drop = Object.keys(await local.get(null)).filter((k) => [`keys:${lv}`, `activity:${lv}`, `tree:${lv}`, `tokens:${lv}`, `mtree:${lv}`, `mact:${lv}`, `pend:keys:${lv}`].some((p) => k === p || k.startsWith(p + ":")));
        await local.set({ vaults: rest }); if (drop.length) await local.remove(drop);
        const { vault: active } = await wallet();
        if (sameAddr(active, vault)) await switchTo(rest[0].vault);
        return { left: rest.length };
    },
    async create() { const seed = newSeed(); await session.set({ pending: seed }); return { words: seedToWords(seed) }; },
    async createConfirm({ password }) { return createConfirm(password); },
    async cancelCreate() { await session.remove("pending"); return {}; },
    async import({ words, password, reset }) {
        if (reset) {   // "forgot password": start this device over with these words and a new password
            if (String(password || "").length < 8) throw new Error("Use at least 8 characters.");
            try { getBytes(wordsToSeed(normWords(words))); } catch { throw new Error("Those are not 24 valid backup words."); }
            await lock(); await local.clear();
        }
        return importWords(words, password);
    },
    async unlock({ password }) { await unlockWith(password); return {}; },
    async lock() { await lock(); return {}; },
    async overview() {
        const ctx = await activeCtx();
        const base = { chain: chainView(ctx.c), multi: ctx.multi };
        if (ctx.unsupported) return { ...base, unsupported: true, vault: ctx.vault, balWei: "0", bal: "0", positions: [], usdPrice: null };
        const [v, px, extra] = await Promise.all([vaultState(ctx), prices(), importedTokens(ctx)]);
        const known = new Set((v.positions || []).map((p) => String(p.token).toLowerCase()));
        return { ...base, ...v, bal: fmtUnits(BigInt(v.balWei), 18, 8), usdPrice: px[ctx.chainId] ?? null, bnbUsd: px[56] ?? null,
            positions: [...(v.positions || []), ...extra.filter((t) => !known.has(t.token.toLowerCase()))] };
    },
    async activity() { const ctx = await activeCtx(); return ctx.unsupported ? [] : (await getLocal(ctx.actKey)) || []; },
    async tokeninfo({ ca }) { const ctx = await activeCtx(); if (ctx.unsupported) throw classicOnly(ctx); return tokenInfo(ctx, ca); },
    async addToken({ ca }) { const ctx = await activeCtx(); if (ctx.unsupported) throw classicOnly(ctx); return addToken(ctx, ca); },
    async removeToken({ ca }) { const ctx = await activeCtx(); const list = (await getLocal(ctx.tokensKey)) || []; await local.set({ [ctx.tokensKey]: list.filter((t) => !sameAddr(t.ca, ca)) }); return {}; },
    async fees() {
        const ctx = await activeCtx(); if (ctx.unsupported) throw classicOnly(ctx);
        const v = await vaultState(ctx); const activate = ctx.multi && !v.exists;
        const [a, b] = await Promise.all([relayParams(ctx, 100000, activate), relayParams(ctx, 200000, activate)]);
        return { native: a.relayerFee, bnb: a.relayerFee, token: b.relayerFee, activate };
    },
    async gasWallet() {
        const addr = await gasWalletAddress(); const chainId = await activeChainId();
        return { address: addr, chain: chainView(chainOf(chainId)), bal: addr ? String(BigInt(await rpc(chainId, "eth_getBalance", [addr, "latest"]).catch(() => "0x0"))) : "0", relay: (await getLocal("settings"))?.relay || "auto" };
    },
    async sweepGas() { return sweepGas(); },
    async setRelay({ relay }) { const s = (await getLocal("settings")) || {}; await local.set({ settings: { ...s, relay: relay === "own" ? "own" : "auto" } }); return {}; },
    async send(m) { return send(m); },
    async reveal({ password }) { const K = await walletKey(password); return { words: seedToWords(await seedOf(K, (await wallet()).vault)) }; },
    async setAutoLock({ minutes }) { const s = (await getLocal("settings")) || {}; await local.set({ settings: { ...s, autoLock: Number(minutes) } }); await touch(); return {}; },
    async sites() { return sites(); },
    async disconnect({ origin }) { const s = await sites(); delete s[origin]; await local.set({ sites: s }); broadcast("accountsChanged", [], origin); return {}; },
    async remove({ password }) { await walletKey(password); await lock(); await local.clear(); broadcast("accountsChanged", []); return {}; },
    async request({ id }) { const k = `req:${id}`; const r = (await session.get(k))[k] || null; return r && r.chainId ? { ...r, chain: chainView(chainOf(r.chainId)) } : r; },
    async estimate({ id }) {
        const k = `req:${id}`; const req = (await session.get(k))[k]; if (!req?.tx) return null;
        const { vault } = await wallet();
        try {
            const chainId = req.chainId ?? 56;
            const ctx = await ctxFor(vault, chainId);
            const v = await vaultState(ctx);
            const callGas = await dappCallGas(chainId, vault, req.tx);
            await rpc(chainId, "eth_estimateGas", [{ from: vault, to: req.tx.to, value: req.tx.value, data: req.tx.data }]);
            const p = await relayParams(ctx, callGas, ctx.multi && !v.exists);
            return { ok: true, fee: p.relayerFee, activate: ctx.multi && !v.exists };
        } catch (e) { return { ok: false, reason: e.message }; }
    },
    async approve({ id }) { return approve(id); },
    async reject({ id }) { await finishRequest(id, null, { code: 4001, message: "The user rejected the request." }); return {}; },
};
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    (async () => {
        if (msg?.type === "dapp") {   // from content.js: only the tab's own origin is trusted, never a value in the message
            const origin = new URL(sender.url || sender.origin || "about:blank").origin;
            const result = await dappRequest(msg.payload, origin, sender.tab?.id, msg.reqId);
            return result === PENDING ? { pending: true } : { result };
        }
        if (sender.id !== chrome.runtime.id || (sender.url && !sender.url.startsWith(chrome.runtime.getURL("")))) throw new Error("not allowed");
        const h = handlers[msg?.type]; if (!h) throw new Error("unknown request");
        return { result: await h(msg.data || {}) };
    })().then((r) => reply({ ok: true, ...r })).catch((e) => reply({ ok: false, error: e.message, code: e.code }));
    return true;
});
// a closed approval window counts as "rejected"
chrome.windows.onRemoved.addListener(async () => {
    const all = await session.get(null);
    const open = await chrome.windows.getAll({ populate: true });
    const live = new Set(open.flatMap((w) => (w.tabs || []).map((t) => (t.url || "").match(/#approve=([\w-]+)/)?.[1]).filter(Boolean)));
    for (const k of Object.keys(all)) if (k.startsWith("req:") && !live.has(k.slice(4))) finishRequest(k.slice(4), null, { code: 4001, message: "The user rejected the request." });
});
