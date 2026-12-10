// QVault browser signer (Web Worker). The 24 words live only here, for the length of one task, then are dropped.
// Nothing in this file talks to the network: the page sends public results (root, signature) to the server.
import { newSeed, seedToWords, wordsToSeed, buildTree, KeyState, callAction, Kind } from "/js/qvault.mjs";

const norm = (w) => String(w || "").toLowerCase().trim().replace(/\s+/g, " ");

self.onmessage = (e) => {
    const { id, cmd, a } = e.data;
    try {
        let r;
        if (cmd === "new") {                       // fresh vault: random seed → words + public key-tree root
            const seed = newSeed();
            const t = buildTree(seed, 0);
            r = { words: seedToWords(seed), root: t.root, pubSeed: t.pubSeed };
        } else if (cmd === "tree") {               // words → public root for an epoch (to find or check the vault)
            const t = buildTree(wordsToSeed(norm(a.words)), a.epoch || 0);
            r = { root: t.root, pubSeed: t.pubSeed };
        } else if (cmd === "sign") {               // words + action → signature (one-time key `leaf`)
            const seed = wordsToSeed(norm(a.words));
            const ks = new KeyState(seed, a.state || { epoch: a.epoch, used: {} });
            if (ks.tree.root.toLowerCase() !== String(a.root).toLowerCase()) throw new Error("These 24 words don't control this vault.");
            const calls = a.calls.map((c) => ({ target: c.target, value: BigInt(c.value), data: c.data }));
            const action = callAction({ calls, leaf: a.leaf, deadline: BigInt(a.deadline), relayerFee: BigInt(a.relayerFee), callGas: BigInt(a.callGas) });
            const s = ks.sign(action, BigInt(a.chainId), a.vault);
            const out = { ...s.action, kind: Kind.CALL, calls: s.action.calls.map((c) => ({ target: c.target, value: String(c.value), data: c.data })),
                relayerFee: String(s.action.relayerFee), callGas: String(s.action.callGas), deadline: String(s.action.deadline) };
            r = { action: out, sig: s.sig, proof: s.proof, state: ks.state };
        } else throw new Error("unknown task");
        self.postMessage({ id, r });
    } catch (err) {
        self.postMessage({ id, error: String(err?.message || err) });
    }
};
