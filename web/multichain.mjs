// Multichain relay for the browser extension: one vault address on every network in js/chains.mjs.
// The server never sees a key. It relays what the extension signed: a one-time activation the first time a
// vault is used on a network, then signed vault actions. The vault pays the gas back inside each action.
import { ethers } from "ethers";
import { CHAINS, chainById, chainByKey } from "../js/chains.mjs";
import { masterLeafOf } from "../js/qvault.mjs";
import { decodeReason } from "../bot/engine.mjs";

export const DETERMINISTIC_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const VAULT_ABI = [
    "function execute((uint8 kind,(address target,uint256 value,bytes data)[] calls,bytes32 newRoot,bytes32 newPubSeed,uint256 relayerFee,uint256 callGas,uint32 leaf,uint64 deadline) a, bytes32[67] sig, bytes32[10] proof) returns (bool ok, bytes result)",
    "function nextLeaf() view returns (uint32)", "function epoch() view returns (uint32)", "function root() view returns (bytes32)", "function keysLeft() view returns (uint256)",
    "event Executed(uint32 indexed epoch, uint32 indexed leaf, uint256 calls)", "event Rotated(uint32 indexed epoch, bytes32 root, bytes32 pubSeed)",
];
const FACTORY_ABI = [
    "function create((bytes32 masterRoot,bytes32 masterPubSeed,bytes32 salt,bytes32 root,bytes32 pubSeed,uint32 leaf) a, bytes32[67] sig, bytes32[10] proof) returns (address)",
    "function predict(bytes32 masterRoot, bytes32 masterPubSeed, bytes32 salt) view returns (address)",
    "function implementation() view returns (address)",
];
const VAULT_IF = new ethers.Interface(VAULT_ABI), FACTORY_IF = new ethers.Interface(FACTORY_ABI);
// Gas a relayed action is charged for, on top of its callGas/2 (verification ~250k, activation ~310k).
const BASE_GAS = 450_000n, ACTIVATE_GAS = 350_000n;
// Rollups: Nitro chains count the L1 data cost in L2 gas; OP Stack chains bill it apart. Both are covered here.
const NITRO_EXTRA_GAS = 600_000n, OP_L1_BUFFER = ethers.parseEther("0.00002");
const READ_METHODS = new Set(["eth_chainId", "net_version", "eth_blockNumber", "eth_call", "eth_getBalance", "eth_estimateGas", "eth_gasPrice",
    "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getCode", "eth_getLogs", "eth_feeHistory", "eth_maxPriorityFeePerGas",
    "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getTransactionCount", "eth_getStorageAt", "eth_sendRawTransaction"]);

/**
 * @param rpcOverrides  { key: url } server-side endpoints (e.g. your own nodes); others use the public rpcs
 * @param relayerKey    the relayer's private key (the same address on every chain)
 * @param factory       QVaultMultichainFactory address (the same on every chain)
 */
export function createMultichain({ rpcOverrides = {}, relayerKey, factory, hit, log = console.log }) {
    const net = new Map();
    for (const c of CHAINS) {
        const url = rpcOverrides[c.key] || c.rpcs[0];
        if (!url) continue;
        const provider = new ethers.JsonRpcProvider(url, c.id, { staticNetwork: ethers.Network.from(c.id), batchMaxCount: 1 });
        net.set(c.id, { c, url, provider, relayer: new ethers.Wallet(relayerKey, provider), gas: { at: 0, gp: 0n }, nonceLock: Promise.resolve(), lastNonce: -1, impl: null });
    }
    const N = (id) => { const n = net.get(Number(id)); if (!n) throw Object.assign(new Error("unsupported network"), { status: 400 }); return n; };

    async function implOf(n) {
        if (!n.impl) n.impl = await new ethers.Contract(factory, FACTORY_ABI, n.provider).implementation();
        return n.impl;
    }
    /** current gas price on a chain, +20%, at least the chain's floor; cached 15 s */
    async function gasPrice(n) {
        if (Date.now() - n.gas.at < 15_000) return n.gas.gp;
        let gp = BigInt(await n.provider.send("eth_gasPrice", []));
        gp = (gp * 120n) / 100n;
        const floor = ethers.parseUnits(String(n.c.minGasGwei || 0), "gwei");
        if (gp < floor) gp = floor;
        n.gas = { at: Date.now(), gp };
        return gp;
    }
    async function params(chainId, callGas, activate) {
        const n = N(chainId);
        const gp = await gasPrice(n);
        let gas = BASE_GAS + BigInt(callGas) / 2n + (activate ? ACTIVATE_GAS : 0n);
        if (n.c.nitro) gas += NITRO_EXTRA_GAS * (activate ? 2n : 1n);
        const relayerFee = gas * gp + (n.c.opStack ? OP_L1_BUFFER * (activate ? 2n : 1n) : 0n);
        return { chainId: n.c.id, gasPrice: gp, relayerFee };
    }
    const takeNonce = (n) => { const p = n.nonceLock.catch(() => {}).then(async () => {
        const pending = Number(BigInt(await n.provider.send("eth_getTransactionCount", [n.relayer.address, "pending"])));
        n.lastNonce = Math.max(pending, n.lastNonce + 1);
        return n.lastNonce;
    }); n.nonceLock = p; return p; };
    /** send a relayer tx, wait until the relayer's nonce moves past it, then read the receipt */
    async function send(n, to, data, fallbackGas) {
        let gasLimit;
        try { gasLimit = (BigInt(await n.provider.send("eth_estimateGas", [{ from: n.relayer.address, to, data }])) * 125n) / 100n; }
        catch { gasLimit = fallbackGas; }
        if (gasLimit < fallbackGas && !n.c.nitro) gasLimit = fallbackGas;
        const gp = await gasPrice(n);
        const nonce = await takeNonce(n);
        const raw = await n.relayer.signTransaction({ to, data, nonce, gasLimit, gasPrice: gp, chainId: n.c.id, type: 0 });
        const hash = ethers.keccak256(raw);
        try { await n.provider.send("eth_sendRawTransaction", [raw]); }
        catch (e) { n.lastNonce = Math.min(n.lastNonce, nonce - 1); throw e; }
        for (let i = 0; i < 120; i++) {
            const rc = await n.provider.send("eth_getTransactionReceipt", [hash]).catch(() => null);
            if (rc) return { hash, landed: true, ok: rc.status === "0x1", logs: rc.logs };
            await new Promise((r) => setTimeout(r, i < 20 ? 500 : 1500));
        }
        return { hash, landed: false, ok: false };
    }
    async function vaultState(chainId, vault) {
        const n = N(chainId);
        vault = ethers.getAddress(vault);
        const [code, bal] = await Promise.all([n.provider.getCode(vault), n.provider.getBalance(vault)]);
        if (code === "0x") return { chainId: n.c.id, vault, exists: false, balWei: bal, nextLeaf: 0, epoch: 0, root: null, keysLeft: 1023 };
        if (!code.toLowerCase().includes((await implOf(n)).slice(2).toLowerCase())) throw Object.assign(new Error("That address is not a Quantum Vault."), { status: 404 });
        const v = new ethers.Contract(vault, VAULT_ABI, n.provider);
        const [nextLeaf, epoch, root, keysLeft] = await Promise.all([v.nextLeaf(), v.epoch(), v.root(), v.keysLeft()]);
        return { chainId: n.c.id, vault, exists: true, balWei: bal, nextLeaf: Number(nextLeaf), epoch: Number(epoch), root, keysLeft: Number(keysLeft) };
    }
    const asAction = (a) => ({ kind: Number(a.kind), calls: (a.calls || []).map((c) => ({ target: ethers.getAddress(c.target), value: BigInt(c.value), data: c.data })),
        newRoot: a.newRoot, newPubSeed: a.newPubSeed, relayerFee: BigInt(a.relayerFee), callGas: BigInt(a.callGas), leaf: Number(a.leaf), deadline: BigInt(a.deadline) });

    /** activation (first use on this chain, if needed) + one signed action */
    async function relay({ chainId, vault, activation, actSig, actProof, action, sig, proof }, ip) {
        const n = N(chainId);
        vault = ethers.getAddress(vault);
        const a = asAction(action);
        if (!Array.isArray(sig) || sig.length !== 67 || !Array.isArray(proof) || proof.length !== 10) throw Object.assign(new Error("bad signature"), { status: 400 });
        if (a.callGas > 5_000_000n) throw Object.assign(new Error("callGas too high"), { status: 400 });
        let code = await n.provider.getCode(vault);
        const activate = code === "0x";
        const need = await params(n.c.id, a.kind === 1 ? 21000n : a.callGas, activate);
        if (a.relayerFee < need.relayerFee * 9n / 10n) throw Object.assign(new Error("The network fee went up. Try again."), { status: 409 });
        const rb = await n.provider.getBalance(n.relayer.address);
        if (rb < need.relayerFee * 3n) throw Object.assign(new Error(`The relayer is low on ${n.c.symbol} on ${n.c.name}. Try again later.`), { status: 503 });
        let activationHash = null;
        if (activate) {
            if (!activation || !Array.isArray(actSig) || actSig.length !== 67 || !Array.isArray(actProof) || actProof.length !== 10) throw Object.assign(new Error("This vault is not active on this network yet: the activation is missing."), { status: 400 });
            const act = { masterRoot: activation.masterRoot, masterPubSeed: activation.masterPubSeed, salt: activation.salt, root: activation.root, pubSeed: activation.pubSeed, leaf: Number(activation.leaf) };
            if (act.leaf !== masterLeafOf(n.c.id)) throw Object.assign(new Error("wrong activation key for this network"), { status: 400 });
            const fac = new ethers.Contract(factory, FACTORY_ABI, n.provider);
            if (ethers.getAddress(await fac.predict(act.masterRoot, act.masterPubSeed, act.salt)) !== vault) throw Object.assign(new Error("activation is for another vault"), { status: 400 });
            // the relayer pays the activation, so the vault must already hold this action's value plus the whole fee
            const value = a.calls.reduce((t, c) => t + c.value, 0n);
            if ((await n.provider.getBalance(vault)) < value + a.relayerFee) return { ok: false, simulatedOnly: true, reason: `the vault needs ${ethers.formatEther(value + a.relayerFee)} ${n.c.symbol} on ${n.c.name} for this, including the network fee` };
            if (hit && !hit(`mc-activate:${ip}`, 6, 3600)) throw Object.assign(new Error("Too many new networks at once. Try again later."), { status: 429 });
            const data = FACTORY_IF.encodeFunctionData("create", [act, actSig, actProof]);
            try { await n.provider.send("eth_call", [{ from: n.relayer.address, to: factory, data }, "latest"]); }
            catch (e) { return { ok: false, simulatedOnly: true, reason: "activation refused: " + decodeReason(e.data || e.info?.error?.data || e.message) }; }
            const r = await send(n, factory, data, 500_000n);
            if (!r.ok) throw new Error(r.landed ? "the activation reverted" : "the activation did not confirm, try again");
            activationHash = r.hash;
            log(`[mc] activated ${vault} on ${n.c.name} ${r.hash}`);
        }
        const v = new ethers.Contract(vault, VAULT_ABI, n.provider);
        let sim;
        try { sim = await v.execute.staticCall(a, sig, proof, { from: n.relayer.address }); }
        catch (e) { sim = [false, e.data || e.shortMessage || e.message]; }
        if (!sim[0]) return { ok: false, simulatedOnly: true, activationHash, reason: decodeReason(sim[1]) };
        const r = await send(n, vault, VAULT_IF.encodeFunctionData("execute", [a, sig, proof]), 650_000n + (a.callGas * 65n) / 63n);
        let ok = r.ok;
        const done = VAULT_IF.getEvent(a.kind === 1 ? "Rotated" : "Executed").topicHash;   // a "Failed" event means the calls reverted
        if (ok) ok = (r.logs || []).some((l) => l.address.toLowerCase() === vault.toLowerCase() && l.topics[0] === done);
        return { ok, hash: r.hash, activationHash, chainId: n.c.id, reason: ok ? null : r.landed ? "the vault rejected the action" : "not confirmed yet: it may still land" };
    }

    /* prices of each chain's native coin, cached 2 minutes */
    let px = { at: 0, map: {} };
    async function prices() {
        if (Date.now() - px.at < 120_000) return px.map;
        const ids = [...new Set(CHAINS.map((c) => c.coingecko).filter(Boolean))].join(",");
        try {
            const j = await (await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`, { signal: AbortSignal.timeout(8000) })).json();
            const map = {}; for (const c of CHAINS) if (c.coingecko && j[c.coingecko]?.usd) map[c.id] = j[c.coingecko].usd;
            px = { at: Date.now(), map };
        } catch { /* keep the last prices */ }
        return px.map;
    }

    /** JSON-RPC proxy for the networks served from our own nodes (read calls + raw transactions only) */
    async function proxy(key, payload, ip) {
        const c = chainByKey(key);
        if (!c?.proxied || !net.has(c.id)) throw Object.assign(new Error("unknown network"), { status: 404 });
        if (hit && !hit(`rpc:${ip}`, 300, 60)) throw Object.assign(new Error("rate limited"), { status: 429 });
        const n = net.get(c.id);
        const one = async (m) => {
            if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return { jsonrpc: "2.0", id: m?.id ?? null, error: { code: -32600, message: "invalid request" } };
            if (!READ_METHODS.has(m.method)) return { jsonrpc: "2.0", id: m.id ?? null, error: { code: -32601, message: `${m.method} is not available here` } };
            if (m.method === "eth_getLogs") {
                const f = m.params?.[0] || {};
                const from = f.fromBlock && /^0x/.test(f.fromBlock) ? Number(f.fromBlock) : null, to = f.toBlock && /^0x/.test(f.toBlock) ? Number(f.toBlock) : null;
                if (!f.blockHash && (from === null || (to !== null && to - from > 5000))) return { jsonrpc: "2.0", id: m.id ?? null, error: { code: -32005, message: "eth_getLogs: give fromBlock, at most 5,000 blocks" } };
            }
            const r = await fetch(n.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: m.id ?? 1, method: m.method, params: m.params || [] }), signal: AbortSignal.timeout(20_000) });
            return r.json();
        };
        if (Array.isArray(payload)) { if (payload.length > 10) throw Object.assign(new Error("batch too large"), { status: 400 }); return Promise.all(payload.map(one)); }
        return one(payload);
    }

    const chainsInfo = () => CHAINS.filter((c) => net.has(c.id)).map(({ id, key, name, symbol, explorer, proxied }) => ({ id, key, name, symbol, explorer, proxied: !!proxied }));
    return { params, vaultState, relay, prices, proxy, chainsInfo, relayerAddress: new ethers.Wallet(relayerKey).address, factory, net, N, implOf };
}
