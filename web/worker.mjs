// QVault browser signer (Web Worker). The 24 words live only here, for the length of one task, then are dropped.
// Nothing in this file talks to the network: the page sends public results (root, signature) to the server.
import { newSeed, seedToWords, wordsToSeed, buildTree, KeyState, callAction, Kind,
    masterSeedOf, chainSeedOf, multichainVaultAddress, signActivation, pubSeedFor } from "/js/qvault.mjs";

const norm = (w) => String(w || "").toLowerCase().trim().replace(/\s+/g, " ");
const toWire = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
const sameAddr = (x, y) => String(x).toLowerCase() === String(y).toLowerCase();
// Public key trees built in this worker, kept for the page's visit: building one takes seconds, signing with it doesn't.
// Keyed by the tree's public seed. They hold no secret: signing still needs the words.
const TREES = new Map();
const treeOf = (seed, epoch) => { const k = pubSeedFor(seed, epoch); if (!TREES.has(k)) TREES.set(k, buildTree(seed, epoch)); return TREES.get(k); };
// the multichain address of a seed: its master key tree, through the factory (the same on every network)
const multichainOf = (seed, a) => { const m = treeOf(masterSeedOf(seed), 0); return { m, vault: multichainVaultAddress(a.factory, a.impl, m.root, m.pubSeed) }; };
const signCalls = (ks, a) => {
    const calls = a.calls.map((c) => ({ target: c.target, value: BigInt(c.value), data: c.data }));
    const action = callAction({ calls, leaf: a.leaf, deadline: BigInt(a.deadline), relayerFee: BigInt(a.relayerFee), callGas: BigInt(a.callGas) });
    const s = ks.sign(action, BigInt(a.chainId), a.vault);
    return { action: { ...toWire(s.action), kind: Kind.CALL }, sig: s.sig, proof: s.proof, state: ks.state };
};

self.onmessage = (e) => {
    const { id, cmd, a } = e.data;
    try {
        let r;
        if (cmd === "new") {                       // fresh classic vault: random seed → words + public key-tree root
            const seed = newSeed();
            const t = buildTree(seed, 0);
            r = { words: seedToWords(seed), root: t.root, pubSeed: t.pubSeed };
        } else if (cmd === "mnew") {               // fresh multichain vault: random seed → words + its address
            const seed = newSeed();
            r = { words: seedToWords(seed), vault: multichainOf(seed, a).vault };
        } else if (cmd === "tree") {               // words → public root for an epoch (to find or check the vault)
            const t = buildTree(wordsToSeed(norm(a.words)), a.epoch || 0);
            r = { root: t.root, pubSeed: t.pubSeed };
        } else if (cmd === "maddr") {              // words → the multichain address, and the classic root (an older vault)
            const seed = wordsToSeed(norm(a.words));
            const t = buildTree(seed, 0);
            r = { vault: multichainOf(seed, a).vault, root: t.root, pubSeed: t.pubSeed };
        } else if (cmd === "sign") {               // words + action → signature (one-time key `leaf`), classic vault
            const seed = wordsToSeed(norm(a.words));
            const ks = new KeyState(seed, a.state || { epoch: a.epoch, used: {} });
            if (ks.tree.root.toLowerCase() !== String(a.root).toLowerCase()) throw new Error("These 24 words don't control this vault.");
            r = signCalls(ks, a);
        } else if (cmd === "mprep") {              // build (and keep) the key trees a multichain send needs, before the fee is read
            const seed = wordsToSeed(norm(a.words));
            const t = treeOf(chainSeedOf(seed, a.chainId), a.epoch || 0);
            if (a.activate) { if (!sameAddr(multichainOf(seed, a).vault, a.vault)) throw new Error("These 24 words don't control this vault."); }
            else if (t.root.toLowerCase() !== String(a.root).toLowerCase()) throw new Error("These 24 words don't control this vault.");
            r = { ok: true };
        } else if (cmd === "msign") {              // multichain vault on network a.chainId: its own key tree, plus the activation on first use
            const seed = wordsToSeed(norm(a.words));
            const cs = chainSeedOf(seed, a.chainId);
            const ks = new KeyState(cs, a.state || { epoch: a.epoch, used: {} }, (ep) => treeOf(cs, ep));
            let act = null;
            if (a.activate) {                      // not on this network yet: the words must give this address, then the master key signs the network's tree
                const { m, vault } = multichainOf(seed, a);
                if (!sameAddr(vault, a.vault)) throw new Error("These 24 words don't control this vault.");
                act = toWire(signActivation(seed, m, ks.tree, Number(a.chainId), a.vault));
            } else if (ks.tree.root.toLowerCase() !== String(a.root).toLowerCase()) throw new Error("These 24 words don't control this vault.");
            r = { ...signCalls(ks, a), act };
        } else throw new Error("unknown task");
        self.postMessage({ id, r });
    } catch (err) {
        self.postMessage({ id, error: String(err?.message || err) });
    }
};
