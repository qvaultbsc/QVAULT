// QVault engine: create / import vaults, and run signed actions (sign → simulate on our node → submit → confirm).
// One action at a time per user (a lock), the leaf always comes from the chain, the key state is saved before
// any signature leaves, and a failed simulation (never broadcast) frees its key again.
import { ethers } from "ethers";
import { KeyState, buildTree, callAction, rotateAction, newSeed, seedToWords, wordsToSeed, serializeTree, deserializeTree, pubSeedFor, LEAVES } from "../js/qvault.mjs";
import { submitRaw } from "./chain.mjs";

const VAULT_ABI = [
    "function execute((uint8 kind,(address target,uint256 value,bytes data)[] calls,bytes32 newRoot,bytes32 newPubSeed,uint256 relayerFee,uint256 callGas,uint32 leaf,uint64 deadline) a, bytes32[67] sig, bytes32[10] proof) returns (bool ok, bytes result)",
    "function nextLeaf() view returns (uint32)", "function epoch() view returns (uint32)", "function root() view returns (bytes32)", "function keysLeft() view returns (uint256)",
];
const FACTORY_ABI = ["function create(bytes32 root, bytes32 pubSeed, bytes32 salt) payable returns (address)", "function predict(bytes32 root, bytes32 pubSeed, bytes32 salt) view returns (address)", "function createFee() view returns (uint256)", "function implementation() view returns (address)"];
const SALT = ethers.ZeroHash;   // the vault address depends on the seed only, so 24 words restore it anywhere
const ROTATE_AT = 8;            // keys left before an automatic rotation

export function createEngine({ provider, relayerKey, factory, store, gasGwei = "0.1", blockrazor = null, chainId = 56n }) {
    const relayer = new ethers.Wallet(relayerKey, provider);
    const fac = new ethers.Contract(factory, FACTORY_ABI, relayer);
    const gp = ethers.parseUnits(String(gasGwei), "gwei");
    const locks = new Map();
    const withLock = (userId, fn) => {
        const prev = locks.get(userId) || Promise.resolve();
        const next = prev.catch(() => {}).then(fn);
        locks.set(userId, next.finally(() => { if (locks.get(userId) === next) locks.delete(userId); }));
        return next;
    };
    const treeLoader = (vault) => (epoch) => {
        const b = store.getTree(vault, epoch);
        return b ? deserializeTree(b, epoch, null) : null;
    };
    const cacheTree = (vault, tree) => store.putTree(vault, tree.epoch, serializeTree(tree));

    function keysFor(user) {
        const load = treeLoader(user.vault);
        const ks = new KeyState(user.seed, user.state, (epoch) => {
            const t = load(epoch);
            if (t) t.pubSeed = pubSeedFor(user.seed, epoch);
            return t;
        });
        cacheTree(user.vault, ks.tree);
        return ks;
    }

    // one relayer, many users: hand out nonces under a lock so two relays never reuse one (the waiting happens outside the lock)
    let nonceLock = Promise.resolve(); let lastNonce = -1;
    const takeNonce = () => { const p = nonceLock.catch(() => {}).then(async () => {
        const pending = Number(BigInt(await provider.send("eth_getTransactionCount", [relayer.address, "pending"])));
        lastNonce = Math.max(pending, lastNonce + 1);
        return lastNonce;
    }); nonceLock = p; return p; };

    /** Send a relayer tx and wait until the relayer nonce moves (no receipts needed). */
    async function relay(to, data, gasLimit) {
        const nonce = await takeNonce();
        const raw = await relayer.signTransaction({ to, data, nonce, gasLimit, gasPrice: gp, chainId, type: 0 });
        const hash = ethers.keccak256(raw);
        const via = await submitRaw(raw, provider, blockrazor).catch((e) => { lastNonce = Math.min(lastNonce, nonce - 1); throw e; });
        for (let i = 0; i < 60; i++) {
            if (Number(BigInt(await provider.send("eth_getTransactionCount", [relayer.address, "latest"]))) > nonce) return { hash, via, landed: true };
            await new Promise((r) => setTimeout(r, i < 10 ? 500 : 1500));
            if (i === 20 && via === "BlockRazor") await provider.send("eth_sendRawTransaction", [raw]).catch(() => {});   // not in yet: public too (same tx)
        }
        return { hash, via, landed: false };
    }

    async function deploy(userId, seed) {
        const tree = buildTree(seed, 0);
        const vault = await fac.predict(tree.root, tree.pubSeed, SALT);
        if ((await provider.getCode(vault)) === "0x") {
            const fee = await fac.createFee();
            if (fee > 0n) throw new Error("factory create fee is not supported by the relayer yet");
            const r = await relay(factory, fac.interface.encodeFunctionData("create", [tree.root, tree.pubSeed, SALT]), 400_000n);
            if (!r.landed || (await provider.getCode(vault)) === "0x") throw new Error("vault creation did not land, try again");
        }
        return { vault, tree };
    }

    return {
        relayer: relayer.address,
        getUser: (userId) => store.getUser(userId),

        async createVault(userId) {
            if (store.getUser(userId)) throw new Error("you already have a vault");
            const seed = newSeed();
            const { vault, tree } = await deploy(userId, seed);
            store.addUser(userId, vault, seed, { epoch: 0, used: {} });
            cacheTree(vault, tree);
            return { vault, words: seedToWords(seed) };
        },

        async importVault(userId, words) {
            if (store.getUser(userId)) throw new Error("you already have a vault — remove it first");
            const seed = wordsToSeed(words);
            const tree0 = buildTree(seed, 0);
            const vault = await fac.predict(tree0.root, tree0.pubSeed, SALT);
            const v = new ethers.Contract(vault, VAULT_ABI, provider);
            let epoch = 0;
            if ((await provider.getCode(vault)) === "0x") await deploy(userId, seed);   // never used: create it now
            else epoch = Number(await v.epoch());
            // every leaf below the chain's nextLeaf is spent; mark them so nothing re-signs with them
            const next = Number(await v.nextLeaf().catch(() => 0));
            const used = {};
            for (let i = 0; i < next; i++) used[`${epoch}:${i}`] = "spent";
            store.addUser(userId, vault, seed, { epoch, used });
            cacheTree(vault, tree0);
            return { vault, epoch };
        },

        // ── HOLD mode: the seed never reaches this server. The browser builds the key tree and signs; we only deploy and relay. ──
        /** deploy a vault from its public root + pubSeed (from the browser) */
        async deployPublic(root, pubSeed) {
            if (!/^0x[0-9a-fA-F]{64}$/.test(root) || !/^0x[0-9a-fA-F]{64}$/.test(pubSeed)) throw new Error("bad root or pubSeed");
            const vault = await fac.predict(root, pubSeed, SALT);
            if ((await provider.getCode(vault)) !== "0x") return { vault, existed: true };
            const fee = await fac.createFee();
            if (fee > 0n) throw new Error("factory create fee is not supported by the relayer yet");
            const r = await relay(factory, fac.interface.encodeFunctionData("create", [root, pubSeed, SALT]), 400_000n);
            if (!r.landed || (await provider.getCode(vault)) === "0x") throw new Error("vault creation did not land, try again");
            return { vault, existed: false, hash: r.hash };
        },
        /** what a signed action must pay the relayer, for `callGas` */
        relayParams: (callGas) => ({ gasPrice: gp, relayerFee: (450_000n + BigInt(callGas) / 2n) * gp, chainId }),
        /** relay an action the browser signed. Simulated first: if it would fail it is never broadcast (the browser may reuse the leaf). */
        async relaySigned(vault, action, sig, proof) {
            vault = ethers.getAddress(vault);
            const impl = (await fac.implementation()).slice(2).toLowerCase();
            if (!(await provider.getCode(vault)).toLowerCase().includes(impl)) throw new Error("not a QVault from this factory");
            const a = { kind: Number(action.kind), calls: (action.calls || []).map((c) => ({ target: ethers.getAddress(c.target), value: BigInt(c.value), data: c.data })),
                newRoot: action.newRoot, newPubSeed: action.newPubSeed, relayerFee: BigInt(action.relayerFee), callGas: BigInt(action.callGas), leaf: Number(action.leaf), deadline: BigInt(action.deadline) };
            if (a.relayerFee < (450_000n + a.callGas / 2n) * gp) throw new Error("relayer fee too low for this gas price");
            if (a.callGas > 5_000_000n) throw new Error("callGas too high");
            const v = new ethers.Contract(vault, VAULT_ABI, relayer);
            let sim;
            try { sim = await v.execute.staticCall(a, sig, proof, { from: relayer.address }); }
            catch (e) { sim = [false, e.data || e.shortMessage || e.message]; }
            if (!sim[0]) return { ok: false, simulatedOnly: true, reason: decodeReason(sim[1]) };
            const r = await relay(vault, v.interface.encodeFunctionData("execute", [a, sig, proof]), 650_000n + (a.callGas * 65n) / 63n);
            store.logTrade({ userId: 0, vault, kind: "hold", tx: r.hash, ok: r.landed });
            return { ok: r.landed, hash: r.hash, via: r.via, reason: r.landed ? null : "not confirmed yet — it may still land" };
        },
        /** turn trading OFF: delete the stored seed, key state, cached trees, sessions and Telegram links */
        forget: (userId) => store.forgetUser(userId),

        /** the vault address these 24 words control (no deploy) */
        async vaultOf(words) { const t = buildTree(wordsToSeed(words), 0); return fac.predict(t.root, t.pubSeed, SALT); },

        backupWords: (userId) => seedToWords(store.getUser(userId).seed),

        async status(userId) {
            const u = store.getUser(userId);
            const v = new ethers.Contract(u.vault, VAULT_ABI, provider);
            const [bal, left, epoch] = await Promise.all([provider.getBalance(u.vault), v.keysLeft().catch(() => 0n), v.epoch().catch(() => 0n)]);
            return { vault: u.vault, bal, keysLeft: Number(left), epoch: Number(epoch), backedUp: u.backedUp };
        },

        /**
         * Run a batch of calls from the user's vault. Returns { ok, hash, via, reason }.
         * The relayer is paid back inside the action (relayerFee), so the vault needs a little BNB for gas.
         */
        run(userId, calls, { callGas = 1_500_000n, label = "action" } = {}) {
            return withLock(userId, async () => {
                const user = store.getUser(userId);
                if (!user) throw new Error("no vault yet — /start");
                const ks = keysFor(user);
                const v = new ethers.Contract(user.vault, VAULT_ABI, relayer);
                const [chainEpoch, leaf] = (await Promise.all([v.epoch(), v.nextLeaf()])).map(Number);
                if (chainEpoch !== ks.state.epoch) throw new Error(`key state is on epoch ${ks.state.epoch} but the vault is on ${chainEpoch} — contact support`);
                const relayerFee = (450_000n + callGas / 2n) * gp;
                // clear message instead of a bare "reverted" when the vault can't cover the trade + gas refund
                const need = calls.reduce((t, c) => t + BigInt(c.value || 0n), 0n) + relayerFee;
                const have = await provider.getBalance(user.vault);
                if (have < need) return { ok: false, reason: `vault has ${ethers.formatEther(have)} BNB, needs ${ethers.formatEther(need)} (amount + ${ethers.formatEther(relayerFee)} gas). Deposit BNB to ${user.vault}` };
                const action = callAction({ calls, leaf, deadline: BigInt(Math.floor(Date.now() / 1000) + 300), relayerFee, callGas });
                const signed = ks.sign(action, chainId, user.vault);
                store.saveState(userId, ks.state);            // saved before the signature goes anywhere
                let sim;
                try { sim = await v.execute.staticCall(signed.action, signed.sig, signed.proof, { from: relayer.address }); }
                catch (e) { sim = [false, e.data || e.shortMessage || e.message]; }
                if (!sim[0]) {
                    ks.release(signed.action, chainId, user.vault);   // only our node saw it: the key is still unused
                    store.saveState(userId, ks.state);
                    return { ok: false, reason: decodeReason(sim[1]) };
                }
                const gasLimit = 650_000n + (callGas * 65n) / 63n;
                const r = await relay(user.vault, v.interface.encodeFunctionData("execute", [signed.action, signed.sig, signed.proof]), gasLimit);
                store.logTrade({ userId, vault: user.vault, kind: label, tx: r.hash, ok: r.landed });
                const out = { ok: r.landed, hash: r.hash, via: r.via, reason: r.landed ? null : "not confirmed yet — it may still land" };
                // auto-rotate before the keys run out (uses one key, pays itself back too)
                const left = LEAVES - 1 - (leaf + 1);
                if (r.landed && left <= ROTATE_AT) await this._rotate(userId).catch((e) => console.log("[qvault] rotate failed:", e.message));
                return out;
            });
        },

        async _rotate(userId) {
            const user = store.getUser(userId);
            const ks = keysFor(user);
            const v = new ethers.Contract(user.vault, VAULT_ABI, relayer);
            const leaf = Number(await v.nextLeaf());
            const next = ks.nextTree();
            cacheTree(user.vault, next);
            const signed = ks.sign(rotateAction({ nextTree: next, leaf, relayerFee: 300_000n * gp }), chainId, user.vault);
            store.saveState(userId, ks.state);
            const r = await relay(user.vault, v.interface.encodeFunctionData("execute", [signed.action, signed.sig, signed.proof]), 500_000n);
            if (r.landed && Number(await v.epoch()) === ks.state.epoch + 1) {
                ks.rotated();
                ks.state.used = {};
                store.saveState(userId, ks.state);
            }
        },
    };
}

export function decodeReason(data) {
    if (typeof data !== "string" || !data.startsWith("0x")) return String(data || "reverted").slice(0, 200);
    if (data.startsWith("0x08c379a0")) { try { return ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + data.slice(10))[0]; } catch { /* below */ } }
    const known = { "0x2213513d": "WrongLeaf", "0x5cd5d233": "BadSignature", "0xab143c06": "Reentrancy", "0xed250cd9": "LastLeafIsForRotate" };
    return known[data.slice(0, 10)] || (data === "0x" ? "reverted" : data.slice(0, 74));
}
