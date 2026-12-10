// Quantum Vault extension: background service worker.
//
// It holds the only copy of the wallet logic that touches secrets:
//   - up to 10 vaults. A random 256-bit wallet key is encrypted with the user's password (PBKDF2-SHA256 600k + AES-256-GCM),
//     and each vault's 24-word seed is encrypted with that wallet key (AES-256-GCM), all in storage.local;
//   - while unlocked, the wallet key and the active vault's seed in storage.session (memory only, cleared on lock, auto-lock or browser exit);
//   - WOTS signing with the next one-time key, relayed by https://qvault.finance (the relayer can't change a signed action);
//   - INDEPENDENT MODE: if qvault.finance is unreachable, it reads the vault straight from BNB Chain and submits the
//     same signed action from the user's own small "gas wallet"; the vault refunds that gas in the same transaction.
//   - dApp requests from the page provider (inpage.js → content.js → here).
// Nothing secret leaves the device: the server only ever sees public key-tree roots and finished signatures.
import { newSeed, seedToWords, wordsToSeed, buildTree, serializeTree, deserializeTree, pubSeedFor, KeyState, callAction, rotateAction, Kind } from "./lib/qvault.mjs";
import { getBytes, hexlify, getAddress, isAddress, Interface, Wallet, keccak256, AbiCoder } from "./vendor/ethers.min.js";

const API = "https://qvault.finance";
const RPCS = ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com", "https://bsc-dataseed1.defibit.io"];
const CHAIN_ID = 56;
// the deployed contracts (BNB Chain): enough to use a vault with no server at all
const FACTORY = "0xB3b10C681d3a188eDBd6b8104D865d730958AAd5";
const SALT = "0x" + "00".repeat(32);
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", USDT = "0x55d398326f99059fF775485246999027B3197955", ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const VAULT_IF = new Interface([
    "function execute((uint8 kind,(address target,uint256 value,bytes data)[] calls,bytes32 newRoot,bytes32 newPubSeed,uint256 relayerFee,uint256 callGas,uint32 leaf,uint64 deadline) a, bytes32[67] sig, bytes32[10] proof) returns (bool ok, bytes result)",
    "function nextLeaf() view returns (uint32)", "function epoch() view returns (uint32)", "function root() view returns (bytes32)", "function keysLeft() view returns (uint256)",
    "event Executed(uint32 indexed epoch, uint32 indexed leaf, uint256 calls)",
]);
const FACTORY_IF = new Interface(["function create(bytes32 root, bytes32 pubSeed, bytes32 salt) payable returns (address)", "function predict(bytes32 root, bytes32 pubSeed, bytes32 salt) view returns (address)"]);
const ERC20_IF = new Interface(["function symbol() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"]);
const ROUTER_IF = new Interface(["function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])"]);
const ROTATE_AT = 8;                 // keys left before switching to a fresh set
const MAX_VAULTS = 10;
const local = chrome.storage.local, session = chrome.storage.session;

/* ── small helpers ── */
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const normWords = (w) => String(w || "").toLowerCase().trim().replace(/\s+/g, " ");
const offline = (msg) => Object.assign(new Error(msg || "qvault.finance is unreachable."), { offline: true });
async function api(path, body) {
    let r;
    try { r = await fetch(API + path, { signal: AbortSignal.timeout(body ? 120_000 : 15_000), ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }); }
    catch { throw offline(); }
    if (r.status >= 500) throw offline();
    const j = await r.json().catch(() => { throw offline(); });
    if (!r.ok || j.error) throw new Error(j.error || r.statusText);
    return j;
}
/** JSON-RPC over the public BNB Chain endpoints, trying the next one if an endpoint is down (not if the call itself fails) */
async function rpc(method, params = []) {
    let last;
    for (const url of RPCS) {
        let j;
        try { j = await (await fetch(url, { method: "POST", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); }
        catch (e) { last = e; continue; }
        if (j.error) throw Object.assign(new Error(j.error.message || "RPC error"), { code: j.error.code, data: j.error.data });
        return j.result;
    }
    throw new Error("BNB Chain RPC is unreachable: " + (last?.message || ""));
}
const call = async (to, iface, fn, args = []) => iface.decodeFunctionResult(fn, await rpc("eth_call", [{ to, data: iface.encodeFunctionData(fn, args) }, "latest"]));
const hex = (n) => "0x" + BigInt(n).toString(16);
async function gasPriceDirect() { const g = BigInt(await rpc("eth_gasPrice")); return g > 100_000_000n ? g : 100_000_000n; }   // at least 0.1 gwei, like the relayer

/* ── reads that work with or without qvault.finance ── */
async function vaultState(vault) {
    try { return await api(`/api/vault?addr=${vault}`); }
    catch (e) {
        if (!e.offline) throw e;
        const [[nextLeaf], [epoch], [root], [keysLeft], bal] = await Promise.all([call(vault, VAULT_IF, "nextLeaf"), call(vault, VAULT_IF, "epoch"), call(vault, VAULT_IF, "root"), call(vault, VAULT_IF, "keysLeft"), rpc("eth_getBalance", [vault, "latest"])]);
        return { vault, nextLeaf: Number(nextLeaf), epoch: Number(epoch), root, keysLeft: Number(keysLeft), balWei: BigInt(bal).toString(), bal: fmtUnits(BigInt(bal), 18), positions: [], direct: true };
    }
}
async function relayParams(callGas) {
    try { return await api(`/api/relay-params?callGas=${callGas}`); }
    catch (e) { if (!e.offline) throw e; const gp = await gasPriceDirect(); return { gasPrice: String(gp), relayerFee: String((450_000n + BigInt(callGas) / 2n) * gp), direct: true }; }
}
async function priceUsd() {
    try { return (await api("/api/state")).bnbUsd; }
    catch { try { const [out] = await call(ROUTER, ROUTER_IF, "getAmountsOut", [10n ** 18n, [WBNB, USDT]]); return Number(out[1]) / 1e18; } catch { return null; } }
}
async function tokenInfo(ca, holder) {
    try { return await api(`/api/tokeninfo?ca=${ca}&holder=${holder}`); }
    catch (e) {
        if (!e.offline) throw e;
        const [[symbol], [decimals], [bal]] = await Promise.all([call(ca, ERC20_IF, "symbol").catch(() => ["?"]), call(ca, ERC20_IF, "decimals").catch(() => [18n]), call(ca, ERC20_IF, "balanceOf", [holder])]);
        return { ca, symbol, decimals: Number(decimals), bal: String(bal) };
    }
}
async function predictVault(root, pubSeed) {
    try { return await api(`/api/predict?root=${root}&pubSeed=${pubSeed}`); }
    catch (e) { if (!e.offline) throw e; const [vault] = await call(FACTORY, FACTORY_IF, "predict", [root, pubSeed, SALT]); return { vault, exists: (await rpc("eth_getCode", [vault, "latest"])) !== "0x" }; }
}
async function deployVault(root, pubSeed) {
    try { return await api("/api/deploy", { root, pubSeed }); }
    catch (e) {
        if (!e.offline) throw e;
        const r = await sendFromGasWallet(FACTORY, FACTORY_IF.encodeFunctionData("create", [root, pubSeed, SALT]), 400_000n);   // no server: the user's gas wallet pays the ~0.00002 BNB
        if (!r.ok) throw new Error("The vault wasn't created: " + (r.reason || "transaction failed"));
        return { vault: (await predictVault(root, pubSeed)).vault, hash: r.hash };
    }
}

/* ── the gas wallet: a small regular wallet, used only when qvault.finance can't relay ── */
async function unlockedGasKey() { return (await session.get("gasKey")).gasKey || null; }
async function gasWalletAddress() { const enc = await getLocal("gasAddr"); return enc || null; }
async function ensureGasWallet(password) {
    if (await getLocal("encGas")) return;
    const w = Wallet.createRandom();
    await local.set({ encGas: await encryptSeed(w.privateKey, password), gasAddr: w.address });
}
/** during setup: create the gas wallet with the new password and open it, so a vault can be deployed even without the server */
async function prepGas(password) { await ensureGasWallet(password); await session.set({ gasKey: await decryptSeed(await getLocal("encGas"), password) }); }
async function sweepGas() {
    const key = await unlockedGasKey(); if (!key) throw new Error("Unlock Quantum Vault first.");
    const w = new Wallet(key); const { vault } = await wallet();
    const gp = await gasPriceDirect(); const bal = BigInt(await rpc("eth_getBalance", [w.address, "latest"]));
    const value = bal - 21_000n * gp;
    if (value <= 0n) throw new Error("The gas wallet is empty.");
    const raw = await w.signTransaction({ to: vault, value, gasLimit: 21_000n, gasPrice: gp, nonce: Number(BigInt(await rpc("eth_getTransactionCount", [w.address, "pending"]))), chainId: CHAIN_ID, type: 0 });
    await rpc("eth_sendRawTransaction", [raw]);
    await logActivity(vault, { ok: true, label: `Moved ${fmtUnits(value, 18)} BNB from the gas wallet to the vault`, hash: keccak256(raw) });
    return { hash: keccak256(raw) };
}
async function sendFromGasWallet(to, data, gasLimit) {
    const key = await unlockedGasKey();
    if (!key) throw new Error("Unlock Quantum Vault first.");
    const w = new Wallet(key);
    const gp = await gasPriceDirect();
    const bal = BigInt(await rpc("eth_getBalance", [w.address, "latest"]));
    if (bal < gasLimit * gp) throw new Error(`qvault.finance is unreachable, so your gas wallet sends instead. It needs ${fmtUnits(gasLimit * gp - bal, 18)} more BNB: send a little to ${w.address} (Settings shows it).`);
    try { await rpc("eth_call", [{ from: w.address, to, data, gas: hex(gasLimit) }, "latest"]); }
    catch (e) { return { ok: false, simulatedOnly: true, reason: e.message }; }
    const nonce = Number(BigInt(await rpc("eth_getTransactionCount", [w.address, "pending"])));
    const raw = await w.signTransaction({ to, data, gasLimit, gasPrice: gp, nonce, chainId: CHAIN_ID, type: 0 });
    const hash = keccak256(raw);
    await rpc("eth_sendRawTransaction", [raw]);
    for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const rc = await rpc("eth_getTransactionReceipt", [hash]).catch(() => null);
        if (rc) return { ok: rc.status === "0x1", hash, logs: rc.logs, via: "your gas wallet", reason: rc.status === "0x1" ? null : "the transaction reverted" };
    }
    return { ok: false, hash, reason: "not confirmed yet: it may still land", via: "your gas wallet" };
}
/** submit a signed vault action from the gas wallet; the vault pays relayerFee to msg.sender, i.e. back to the gas wallet */
async function selfRelay(vault, action, sig, proof) {
    const data = VAULT_IF.encodeFunctionData("execute", [action, sig, proof]);
    const gasLimit = 650_000n + (BigInt(action.callGas) * 65n) / 63n;
    try {
        const ret = await rpc("eth_call", [{ from: (await gasWalletAddress()) || undefined, to: vault, data, gas: hex(gasLimit) }, "latest"]);
        const [ok, result] = VAULT_IF.decodeFunctionResult("execute", ret);
        if (!ok) return { ok: false, simulatedOnly: true, reason: "the transfer would fail: " + String(result).slice(0, 80) };
    } catch (e) { return { ok: false, simulatedOnly: true, reason: e.message }; }
    const r = await sendFromGasWallet(vault, data, gasLimit);
    if (r.ok) {   // the outer tx succeeded; check the vault really ran the calls
        const ran = (r.logs || []).some((l) => l.address.toLowerCase() === vault.toLowerCase() && l.topics[0] === VAULT_IF.getEvent("Executed").topicHash);
        if (!ran) return { ...r, ok: false, reason: "the vault rejected the action" };
    }
    return r;
}

/* ── password encryption of the seed ── */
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

/* ── wallet state ── */
const getLocal = async (k) => (await local.get(k))[k];
async function wallet() { return (await local.get(["vault", "settings"])); }   // vault = the active vault
async function unlockedSeed() {
    const { seed, until, seedVault } = await session.get(["seed", "until", "seedVault"]);
    if (!seed || !until || until < Date.now()) { if (seed) await lock(); return null; }
    const { vault } = await wallet();
    if (seedVault && vault && seedVault.toLowerCase() !== vault.toLowerCase()) return null;   // switched vault: the seed belongs to another one
    return seed;
}

/* ── several vaults, one password (MetaMask style) ──
   keyring = the wallet key K, encrypted with the password; vaults = [{ vault, name, encK }], each seed encrypted with K. */
async function vaultList() { return (await getLocal("vaults")) || []; }
const sameAddr = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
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
    await local.set({ keyring: await encryptSeed(K, password), vaults: [{ vault, name: "Vault 1", encK: await encK(K, seed) }] });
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
/** make another vault on this device the active one (unlocked: its seed is opened with the wallet key) */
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
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "autolock") lock(); });

/* key tree: public hashes only, cached so signing takes milliseconds instead of seconds */
async function treeFor(vault, epoch, seed) {
    const k = `tree:${vault.toLowerCase()}:${epoch}`;
    const hex = await getLocal(k);
    if (hex) { try { return deserializeTree(hex, epoch, pubSeedFor(seed, epoch)); } catch { /* rebuild */ } }
    const t = buildTree(seed, epoch);
    await local.set({ [k]: hexlify(serializeTree(t)) });
    return t;
}
const keysKey = (vault) => `keys:${vault.toLowerCase()}`;
async function logActivity(vault, entry) {
    const k = `activity:${vault.toLowerCase()}`;
    const list = (await getLocal(k)) || [];
    list.unshift({ t: Date.now(), ...entry });
    await local.set({ [k]: list.slice(0, 100) });
}

/* ── create / import ── */
async function finishSetup(seed, password, vault, epoch, used) {
    const list = await vaultList();
    if (list.some((x) => sameAddr(x.vault, vault))) { await local.set({ [keysKey(vault)]: { epoch, used } }); return switchTo(vault); }   // already here: just open it
    if (list.length >= MAX_VAULTS) throw new Error(`Quantum Vault holds up to ${MAX_VAULTS} vaults. Remove one first.`);
    let K = await sessionK();
    if (!K) {   // the very first vault: a new wallet key, sealed with the new password
        if (list.length || (await getLocal("keyring"))) throw new Error("Unlock Quantum Vault first.");
        K = hexlify(crypto.getRandomValues(new Uint8Array(32)));
        await local.set({ keyring: await encryptSeed(K, password) });
    }
    const used_ = new Set(list.map((x) => x.name)); let n = list.length + 1; while (used_.has(`Vault ${n}`)) n++;
    await local.set({ vaults: [...list, { vault, name: `Vault ${n}`, encK: await encK(K, seed) }], vault, [keysKey(vault)]: { epoch, used } });
    const gasKey = (await session.get("gasKey")).gasKey || null;
    await setUnlocked(seed, gasKey, K);
    for (const o of Object.keys(await sites())) broadcast("accountsChanged", [vault], o);
}
/** adding a vault: unlocked, below the limit (first vault: a password) */
async function canAdd(password) {
    const list = await vaultList();
    if (!list.length && !(await getLocal("keyring"))) { if (String(password || "").length < 8) throw new Error("Use at least 8 characters."); return { first: true }; }
    if (!(await sessionK())) throw new Error("Unlock Quantum Vault first.");
    if (list.length >= MAX_VAULTS) throw new Error(`Quantum Vault holds up to ${MAX_VAULTS} vaults. Remove one first.`);
    return { first: false };
}
async function createConfirm(password) {
    const { pending } = await session.get("pending");
    if (!pending) throw new Error("Start again: the new words were not kept.");
    const { first } = await canAdd(password);
    const t = await treeFor("pending", 0, pending);
    if (first) await prepGas(password);
    const d = await deployVault(t.root, t.pubSeed);
    await local.set({ [`tree:${d.vault.toLowerCase()}:0`]: await getLocal("tree:pending:0") });
    await local.remove("tree:pending:0");
    await finishSetup(pending, password, d.vault, 0, {});
    await session.remove("pending");
    await logActivity(d.vault, { ok: true, label: "Vault created", hash: d.hash || null });
    return { vault: d.vault };
}
async function importWords(words, password) {
    let seed;
    try { seed = hexlify(getBytes(wordsToSeed(normWords(words)))); } catch { throw new Error("Those are not 24 valid backup words."); }
    const { first } = await canAdd(password);
    const t0 = buildTree(seed, 0);
    if (first) await prepGas(password);
    const p = await predictVault(t0.root, t0.pubSeed);
    let vault = p.vault;
    if (!p.exists) vault = (await deployVault(t0.root, t0.pubSeed)).vault;
    await local.set({ [`tree:${vault.toLowerCase()}:0`]: hexlify(serializeTree(t0)) });
    const v = await vaultState(vault);
    const used = {}; for (let i = 0; i < v.nextLeaf; i++) used[`${v.epoch}:${i}`] = "spent";   // keys the chain already burned
    if (v.epoch > 0) await treeFor(vault, v.epoch, seed);
    await finishSetup(seed, password, vault, v.epoch, used);
    return { vault };
}

/* ── signing + relaying ── */
let signing = Promise.resolve();   // one action at a time: keys are used strictly in order
function signAndRelay(build) { const run = signing.catch(() => {}).then(() => doSignAndRelay(build)); signing = run; return run; }
async function doSignAndRelay({ calls, callGas, label, origin = null, rotate = null }) {
    const seed = await unlockedSeed();
    if (!seed) throw new Error("Quantum Vault is locked.");
    const { vault } = await wallet();
    const v = await vaultState(vault);
    const p = await relayParams(rotate ? 21000 : callGas);
    let st = (await getLocal(keysKey(vault))) || { epoch: v.epoch, used: {} };
    if (st.epoch !== v.epoch) st = { epoch: v.epoch, used: {} };
    const tree = await treeFor(vault, v.epoch, seed);   // cached public tree: no 6-second rebuild per action
    const ks = new KeyState(seed, st, (e) => (e === v.epoch ? tree : null));
    if (ks.tree.root.toLowerCase() !== v.root.toLowerCase()) throw new Error("The stored keys don't match this vault.");
    const relayerFee = BigInt(p.relayerFee);
    const action = rotate
        ? rotateAction({ nextTree: rotate, leaf: v.nextLeaf, relayerFee })
        : callAction({ calls, leaf: v.nextLeaf, deadline: BigInt(Math.floor(Date.now() / 1000) + 300), relayerFee, callGas: BigInt(callGas) });
    const fee = relayerFee + (rotate ? 0n : calls.reduce((a, c) => a + BigInt(c.value || 0), 0n));
    if (BigInt(v.balWei) < fee) throw new Error(`Not enough BNB in the vault: it needs ${Number(fee) / 1e18} BNB including the network fee.`);
    const s = ks.sign(action, BigInt(CHAIN_ID), vault);
    await local.set({ [keysKey(vault)]: ks.state });   // the key is recorded as used BEFORE the signature leaves
    const wire = { ...s.action, calls: s.action.calls.map((c) => ({ target: c.target, value: String(c.value), data: c.data })),
        relayerFee: String(s.action.relayerFee), callGas: String(s.action.callGas), deadline: String(s.action.deadline) };
    // relay through qvault.finance; if it is unreachable (or the user chose so), the SAME signature goes out from the gas wallet
    let r = null;
    if ((await getLocal("settings"))?.relay !== "own") {
        try { r = await api("/api/relay", { vault, action: wire, sig: s.sig, proof: s.proof }); }
        catch (e) {
            if (!e.offline) { ks.release(s.action, BigInt(CHAIN_ID), vault); await local.set({ [keysKey(vault)]: ks.state }); throw e; }   // refused before broadcast
        }
    }
    if (!r) r = await selfRelay(vault, s.action, s.sig, s.proof);
    if (!r.ok && r.simulatedOnly) { ks.release(s.action, BigInt(CHAIN_ID), vault); await local.set({ [keysKey(vault)]: ks.state }); }
    await logActivity(vault, { ok: r.ok, label: r.ok ? label : `Not sent: ${r.reason}`, hash: r.hash || null, origin, key: v.nextLeaf + 1 });
    await touch();
    if (r.ok && !rotate && v.keysLeft - 1 <= ROTATE_AT) maybeRotate().catch(() => {});
    return { ...r, key: v.nextLeaf + 1 };
}
async function maybeRotate() {
    const seed = await unlockedSeed(); if (!seed) return;
    const { vault } = await wallet();
    const v = await vaultState(vault);
    if (v.keysLeft > ROTATE_AT) return;
    const next = await treeFor(vault, v.epoch + 1, seed);
    const r = await signAndRelay({ rotate: next, label: "Switched to a fresh set of 1,023 keys" });
    if (r.ok) await local.set({ [keysKey(vault)]: { epoch: v.epoch + 1, used: {} } });
}
const pad32 = (h) => h.replace(/^0x/, "").toLowerCase().padStart(64, "0");
async function send({ asset, to, amount }) {
    if (!isAddress(to)) throw new Error("Enter a valid 0x address to send to.");
    to = getAddress(to);
    const value = BigInt(amount);
    if (value <= 0n) throw new Error("Enter an amount above 0.");
    if (asset === "bnb") return signAndRelay({ calls: [{ target: to, value, data: "0x" }], callGas: 100000, label: `Sent ${fmtUnits(value, 18)} BNB to ${short(to)}` });
    const t = await tokenInfo(asset, (await wallet()).vault);
    if (value > BigInt(t.bal)) throw new Error(`Not enough ${t.symbol}.`);
    return signAndRelay({ calls: [{ target: getAddress(asset), value: 0n, data: "0xa9059cbb" + pad32(to) + pad32(value.toString(16)) }], callGas: 200000,
        label: `Sent ${fmtUnits(value, t.decimals)} ${t.symbol} to ${short(to)}` });
}
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
function fmtUnits(v, dec, d = 6) { const s = BigInt(v).toString().padStart(dec + 1, "0"); const i = s.slice(0, -dec) || "0"; const f = s.slice(-dec).replace(/0+$/, "").slice(0, d); return f ? `${i}.${f}` : i; }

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
    if (method === "eth_chainId") return "0x38";
    if (method === "net_version") return String(CHAIN_ID);
    if (method === "eth_accounts") return vault && (await sites())[origin] ? [vault] : [];
    if (method === "eth_requestAccounts") {
        if (!vault) throw rpcError(4100, "Set up Quantum Vault first: open the extension.");
        if ((await sites())[origin]) return [vault];
        await openApproval({ kind: "connect", origin, tabId, reqId }); return PENDING;
    }
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") {
        if (String(params?.[0]?.chainId).toLowerCase() === "0x38") return null;
        throw rpcError(4902, "Quantum Vault works on BNB Smart Chain only.");
    }
    if (method === "wallet_getPermissions" || method === "wallet_requestPermissions") return (await sites())[origin] ? [{ parentCapability: "eth_accounts" }] : [];
    if (method === "eth_sendTransaction") {
        if (!vault || !(await sites())[origin]) throw rpcError(4100, "Connect this site to Quantum Vault first.");
        const tx = params?.[0] || {};
        if (!tx.to) throw rpcError(4200, "Quantum Vault can't deploy contracts from a dApp.");
        await openApproval({ kind: "tx", origin, tabId, reqId, tx: { to: getAddress(tx.to), value: tx.value || "0x0", data: tx.data || tx.input || "0x" } });
        return PENDING;
    }
    if (/^(personal_sign|eth_sign|eth_signTypedData)/.test(method)) throw rpcError(4200, "Quantum Vault can't sign messages yet. Transactions work.");
    if (READ_METHODS.has(method)) return rpc(method, params);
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
async function approve(id) {
    const k = `req:${id}`; const req = (await session.get(k))[k];
    if (!req) throw new Error("This request has expired.");
    const { vault } = await wallet();
    if (req.kind === "connect") {
        await local.set({ sites: { ...(await sites()), [req.origin]: { at: Date.now() } } });
        await finishRequest(id, [vault]);
        return { ok: true };
    }
    // a dApp transaction becomes a one-call vault action; gas from a dry estimate made as the vault
    let callGas = 1_500_000;
    try { callGas = Math.min(5_000_000, Math.ceil(Number(BigInt(await rpc("eth_estimateGas", [{ from: vault, to: req.tx.to, value: req.tx.value, data: req.tx.data }]))) * 1.3) + 50_000); } catch { /* keep default */ }
    const r = await signAndRelay({ calls: [{ target: req.tx.to, value: BigInt(req.tx.value), data: req.tx.data }], callGas, label: `dApp transaction on ${req.origin.replace(/^https?:\/\//, "")}`, origin: req.origin });
    if (r.ok) await finishRequest(id, r.hash);
    else await finishRequest(id, null, { code: 4001, message: r.reason || "Not sent" });
    return r;
}

/* ── message router ── */
const handlers = {
    async state() {
        const w = await wallet();
        const list = await vaultList();
        const vaults = list.length ? list.map((x) => ({ vault: x.vault, name: x.name })) : w.vault ? [{ vault: w.vault, name: "Vault 1" }] : [];
        const name = vaults.find((x) => sameAddr(x.vault, w.vault))?.name || "Vault 1";
        return { hasVault: !!w.vault, vault: w.vault || null, name, vaults, max: MAX_VAULTS, locked: !(await unlockedSeed()), autoLock: await autoLockMinutes(), hasPending: !!(await session.get("pending")).pending };
    },
    async switchVault({ vault }) { return switchTo(vault); },
    async renameVault({ vault, name }) {
        const n = String(name || "").trim().slice(0, 24); if (!n) throw new Error("Enter a name.");
        const list = await vaultList(); const v = list.find((x) => sameAddr(x.vault, vault)); if (!v) throw new Error("That vault is not on this device.");
        v.name = n; await local.set({ vaults: list }); return {};
    },
    async vaultBalances() {
        const list = await vaultList(); const out = {};
        await Promise.all(list.map(async (x) => { out[x.vault.toLowerCase()] = String(BigInt(await rpc("eth_getBalance", [x.vault, "latest"]).catch(() => "0x0"))); }));
        return out;
    },
    /** remove ONE vault from this device; the last one removes everything (as before) */
    async removeVault({ vault, password }) {
        await walletKey(password);
        const list = await vaultList();
        if (list.length <= 1) { await lock(); await local.clear(); broadcast("accountsChanged", []); return { left: 0 }; }
        const rest = list.filter((x) => !sameAddr(x.vault, vault));
        const lv = vault.toLowerCase();
        const drop = Object.keys(await local.get(null)).filter((k) => k === `keys:${lv}` || k === `activity:${lv}` || k.startsWith(`tree:${lv}:`));
        await local.set({ vaults: rest }); if (drop.length) await local.remove(drop);
        const { vault: active } = await wallet();
        if (sameAddr(active, vault)) await switchTo(rest[0].vault);
        return { left: rest.length };
    },
    async create() { const seed = newSeed(); await session.set({ pending: seed }); return { words: seedToWords(seed) }; },
    async createConfirm({ password }) { return createConfirm(password); },
    async cancelCreate() { await session.remove("pending"); await local.remove("tree:pending:0"); return {}; },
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
        const { vault } = await wallet();
        const [v, bnbUsd] = await Promise.all([vaultState(vault), priceUsd()]);
        return { ...v, bnbUsd };
    },
    async activity() { const { vault } = await wallet(); return (await getLocal(`activity:${vault.toLowerCase()}`)) || []; },
    async tokeninfo({ ca }) { return tokenInfo(ca, (await wallet()).vault); },
    async fees() { const [a, b] = await Promise.all([relayParams(100000), relayParams(200000)]); return { bnb: a.relayerFee, token: b.relayerFee }; },
    async gasWallet() {
        const addr = await gasWalletAddress();
        return { address: addr, bal: addr ? String(BigInt(await rpc("eth_getBalance", [addr, "latest"]).catch(() => "0x0"))) : "0", relay: (await getLocal("settings"))?.relay || "auto" };
    },
    async sweepGas() { return sweepGas(); },
    async setRelay({ relay }) { const s = (await getLocal("settings")) || {}; await local.set({ settings: { ...s, relay: relay === "own" ? "own" : "auto" } }); return {}; },
    async send(m) { return send(m); },
    async reveal({ password }) { const K = await walletKey(password); return { words: seedToWords(await seedOf(K, (await wallet()).vault)) }; },
    async setAutoLock({ minutes }) { const s = (await getLocal("settings")) || {}; await local.set({ settings: { ...s, autoLock: Number(minutes) } }); await touch(); return {}; },
    async sites() { return sites(); },
    async disconnect({ origin }) { const s = await sites(); delete s[origin]; await local.set({ sites: s }); broadcast("accountsChanged", [], origin); return {}; },
    async remove({ password }) { await walletKey(password); await lock(); await local.clear(); broadcast("accountsChanged", []); return {}; },
    async request({ id }) { const k = `req:${id}`; return (await session.get(k))[k] || null; },
    async estimate({ id }) {
        const k = `req:${id}`; const req = (await session.get(k))[k]; if (!req?.tx) return null;
        const { vault } = await wallet();
        try { const g = await rpc("eth_estimateGas", [{ from: vault, to: req.tx.to, value: req.tx.value, data: req.tx.data }]); const callGas = Math.min(5_000_000, Math.ceil(Number(BigInt(g)) * 1.3) + 50_000); const p = await relayParams(callGas); return { ok: true, fee: p.relayerFee }; }
        catch (e) { return { ok: false, reason: e.message }; }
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
