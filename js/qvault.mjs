// QVault client: post-quantum (WOTS, w = 16, keccak256) key tree + signer.
// Mirrors src/WOTS.sol and test/QVault.t.sol (KeyTree) byte for byte.
//
//   const seed = newSeed();                 // 32 bytes — back it up as 24 words: seedToWords(seed)
//   const tree = buildTree(seed, 0);        // epoch 0 → { pubSeed, root, levels }  (~1–3 s)
//   factory.create(tree.root, tree.pubSeed, salt)
//   const signed = signAction(seed, tree, action, chainId, vault)   // { action, sig, proof }
//   vault.execute(signed.action, signed.sig, signed.proof)          // from any relayer
//
// ONE-TIME KEYS: never sign two different actions with the same leaf. If a tx is dropped,
// re-broadcast the SAME signed action. KeyState below enforces this for you.
import { keccak_256 } from "@noble/hashes/sha3";
import { AbiCoder, Mnemonic, getAddress, getBytes, hexlify, keccak256, randomBytes, toUtf8Bytes } from "ethers";

export const L = 67;
export const W_MAX = 15;
export const HEIGHT = 10;
export const LEAVES = 1 << HEIGHT;
export const Kind = { CALL: 0, ROTATE: 1 };

const coder = AbiCoder.defaultAbiCoder();
export const DOMAIN = keccak256(toUtf8Bytes("QVault.v2"));
const PUBSEED_TAG = getBytes(keccak256(toUtf8Bytes("QVault.pubSeed")));
const ACTION_T = "tuple(uint8 kind,tuple(address target,uint256 value,bytes data)[] calls,bytes32 newRoot,bytes32 newPubSeed,uint256 relayerFee,uint256 callGas,uint32 leaf,uint64 deadline)";

const u256 = (n) => {
    const b = new Uint8Array(32);
    let v = BigInt(n);
    for (let i = 31; v > 0n; i--, v >>= 8n) b[i] = Number(v & 0xffn);
    return b;
};
const cat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
};

/* ── seed ─────────────────────────────────────────────────────────────── */
export const newSeed = () => hexlify(randomBytes(32));
export const seedToWords = (seed) => Mnemonic.entropyToPhrase(getBytes(seed));
export const wordsToSeed = (words) => hexlify(getBytes(Mnemonic.phraseToEntropy(words.trim())));

/** Public seed of key tree #epoch (rotation n uses epoch n). */
export const pubSeedFor = (seed, epoch) => hexlify(keccak_256(cat(getBytes(seed), PUBSEED_TAG, u256(epoch))));

/* ── WOTS ─────────────────────────────────────────────────────────────── */
function chain(pubSeed, leaf, i, x, from, to) {
    const buf = new Uint8Array(96);
    const dv = new DataView(buf.buffer);
    buf.set(pubSeed, 0);
    const adrs = (leaf << 16) | (i << 8);
    for (let s = from; s < to; s++) {
        dv.setUint32(60, adrs | s);
        buf.set(x, 64);
        x = keccak_256(buf);
    }
    return x;
}

const skOf = (seed, pubSeed, leaf, i) => keccak_256(cat(seed, pubSeed, u256((leaf << 8) | i)));

export function digits(digest) {
    const m = getBytes(digest);
    const d = new Array(L);
    let csum = 0;
    for (let i = 0; i < 64; i++) {
        d[i] = i % 2 === 0 ? m[i >> 1] >> 4 : m[i >> 1] & 0x0f;
        csum += W_MAX - d[i];
    }
    d[64] = (csum >> 8) & 0x0f;
    d[65] = (csum >> 4) & 0x0f;
    d[66] = csum & 0x0f;
    return d;
}

/** All 1,024 one-time public keys of tree #epoch, hashed into a Merkle tree. */
export function buildTree(seed, epoch = 0) {
    const s = getBytes(seed);
    const pubSeed = getBytes(pubSeedFor(seed, epoch));
    let lvl = new Array(LEAVES);
    const pk = new Uint8Array(L * 32);
    for (let j = 0; j < LEAVES; j++) {
        for (let i = 0; i < L; i++) pk.set(chain(pubSeed, j, i, skOf(s, pubSeed, j, i), 0, W_MAX), i * 32);
        lvl[j] = keccak_256(pk);
    }
    const levels = [lvl];
    while (lvl.length > 1) {
        const up = new Array(lvl.length / 2);
        for (let k = 0; k < up.length; k++) up[k] = keccak_256(cat(lvl[2 * k], lvl[2 * k + 1]));
        levels.push(up);
        lvl = up;
    }
    return { epoch, pubSeed: hexlify(pubSeed), root: hexlify(lvl[0]), levels };
}

/** Tree → bytes (all levels, 32 bytes per node) for caching; it only holds public key hashes. */
export function serializeTree(tree) {
    const nodes = tree.levels.flat();
    const out = new Uint8Array(nodes.length * 32);
    nodes.forEach((n, i) => out.set(n, i * 32));
    return out;
}
export function deserializeTree(bytes, epoch, pubSeed) {
    const b = getBytes(bytes);
    const levels = [];
    let off = 0;
    for (let size = LEAVES; size >= 1; size >>= 1) {
        const lvl = new Array(size);
        for (let k = 0; k < size; k++, off += 32) lvl[k] = b.slice(off, off + 32);
        levels.push(lvl);
    }
    if (off !== b.length) throw new Error("bad tree cache");
    return { epoch, pubSeed, root: hexlify(levels[HEIGHT][0]), levels };
}

export function digestOf(action, chainId, vault) {
    return keccak256(coder.encode(["bytes32", "uint256", "address", ACTION_T], [DOMAIN, chainId, vault, action]));
}

/** Low-level: WOTS signature + Merkle proof for `digest` with one-time key `leaf`. */
export function signDigest(seed, tree, leaf, digest) {
    const s = getBytes(seed);
    const pubSeed = getBytes(tree.pubSeed);
    const d = digits(digest);
    const sig = d.map((di, i) => hexlify(chain(pubSeed, leaf, i, skOf(s, pubSeed, leaf, i), 0, di)));
    const proof = [];
    for (let h = 0, idx = leaf; h < HEIGHT; h++, idx >>= 1) proof.push(hexlify(tree.levels[h][idx ^ 1]));
    return { sig, proof };
}

/* ── actions ──────────────────────────────────────────────────────────── */
const ZERO32 = "0x" + "00".repeat(32);

/** A batch of calls ({ target, value, data }), all-or-nothing. */
export const callAction = ({ calls, leaf, deadline, relayerFee = 0n, callGas = 1_500_000n }) => ({
    kind: Kind.CALL,
    calls: calls.map((c) => ({ target: c.target, value: BigInt(c.value || 0), data: c.data || "0x" })),
    newRoot: ZERO32, newPubSeed: ZERO32, relayerFee: BigInt(relayerFee), callGas: BigInt(callGas), leaf, deadline: BigInt(deadline),
});

export const rotateAction = ({ nextTree, leaf, relayerFee = 0n }) =>
    ({ kind: Kind.ROTATE, calls: [], newRoot: nextTree.root, newPubSeed: nextTree.pubSeed, relayerFee: BigInt(relayerFee), callGas: 0n, leaf, deadline: 0n });

/**
 * Tracks which one-time keys were used, and refuses anything unsafe:
 *  - a leaf that already signed something (unless it is the very same action → returns the same signature)
 *  - a non-ROTATE action on the last leaf (the contract would refuse it, and the key would be burnt)
 * Persist `state` (JSON) somewhere durable; losing it is the one way to reuse a key by mistake.
 */
export class KeyState {
    /** `loadTree(epoch)` may return a cached tree (or null); it must match what buildTree(seed, epoch) gives. */
    constructor(seed, state = { epoch: 0, used: {} }, loadTree = null) {
        this.seed = seed;
        this.state = state;
        this.loadTree = loadTree;
        this.tree = this.treeFor(state.epoch);
    }

    treeFor(epoch) {
        const cached = this.loadTree?.(epoch);
        if (cached && cached.pubSeed === pubSeedFor(this.seed, epoch)) return cached;
        return buildTree(this.seed, epoch);
    }

    sign(action, chainId, vault) {
        const key = `${this.state.epoch}:${action.leaf}`;
        const digest = digestOf(action, chainId, vault);
        const prev = this.state.used[key];
        if (prev && prev !== digest) throw new Error(`leaf ${action.leaf} already signed a different action — re-broadcast that one instead`);
        if (action.leaf === LEAVES - 1 && action.kind !== Kind.ROTATE) throw new Error("the last leaf can only ROTATE");
        this.state.used[key] = digest; // record BEFORE the signature leaves this function
        return { action, ...signDigest(this.seed, this.tree, action.leaf, digest) };
    }

    /**
     * Free a leaf whose signed action was NEVER broadcast — e.g. its eth_call simulation failed on our
     * own (private) node. Never call this for anything that reached a public mempool or a relay.
     */
    release(action, chainId, vault) {
        const key = `${this.state.epoch}:${action.leaf}`;
        if (this.state.used[key] === digestOf(action, chainId, vault)) delete this.state.used[key];
    }

    /** Call once the vault shows the rotation landed. */
    rotated() {
        this.state.epoch += 1;
        this.tree = this.treeFor(this.state.epoch);
    }

    nextTree() {
        return this.treeFor(this.state.epoch + 1);
    }
}

/* ── multichain (QVaultMultichainFactory) ────────────────────────────────
   One vault address on every chain. The address commits to a MASTER key tree; each chain runs the vault on
   its OWN key tree, chosen by a master signature, so no one-time key is ever used on two chains.
   Frozen derivation (v1): changing any of it would make a master leaf sign a second, different activation. */
const MASTER_TAG = getBytes(keccak256(toUtf8Bytes("QVault.master.v1")));
const CHAIN_TAG = getBytes(keccak256(toUtf8Bytes("QVault.chain.v1")));
export const ACTIVATE_DOMAIN = keccak256(toUtf8Bytes("QVault.activate.v1"));

/** Seed of the master tree (it only ever signs chain activations). */
export const masterSeedOf = (seed) => hexlify(keccak_256(cat(getBytes(seed), MASTER_TAG)));
/** Seed of the key trees this vault uses on `chainId` (rotation n of that chain uses epoch n). */
export const chainSeedOf = (seed, chainId) => hexlify(keccak_256(cat(getBytes(seed), CHAIN_TAG, u256(chainId))));

/**
 * Master leaf of each chain. APPEND-ONLY: a leaf must never be given to a second chain, and an entry must
 * never change, or one master key would sign two different activations.
 */
export const MASTER_LEAF = Object.freeze({
    56: 0, 1: 1, 8453: 2, 42161: 3, 999: 4, 4663: 5, 99901: 6, 137: 7, 143: 8, 43114: 9, 10: 10,
});
export const masterLeafOf = (chainId) => {
    const leaf = MASTER_LEAF[Number(chainId)];
    if (leaf === undefined) throw new Error(`chain ${chainId} is not supported`);
    return leaf;
};

/** CREATE2 address of an EIP-1167 clone of `implementation` made by `factory` (same as Clones.predictDeterministicAddress). */
export function cloneAddress(factory, implementation, salt) {
    const impl = getBytes(implementation), f = getBytes(factory);
    const init = cat(getBytes("0x3d602d80600a3d3981f3363d3d373d3d3d363d73"), impl, getBytes("0x5af43d82803e903d91602b57fd5bf3"));
    const h = keccak_256(cat(new Uint8Array([0xff]), f, getBytes(salt), keccak_256(init)));
    return getAddress(hexlify(h.slice(12)));
}

/** The vault address for a master tree: the same on every chain the factory is deployed on. */
export const multichainVaultAddress = (factory, implementation, masterRoot, masterPubSeed, salt = ZERO32) =>
    cloneAddress(factory, implementation, keccak256(coder.encode(["bytes32", "bytes32", "bytes32"], [masterRoot, masterPubSeed, salt])));

export const activationDigest = (chainId, vault, root, pubSeed) =>
    keccak256(coder.encode(["bytes32", "uint256", "address", "bytes32", "bytes32"], [ACTIVATE_DOMAIN, chainId, vault, root, pubSeed]));

/**
 * The signed activation that brings `vault` up on `chainId` with its first chain tree (epoch 0).
 * Deterministic: asking again for the same chain gives the very same signature, never a second message.
 */
export function signActivation(seed, masterTree, chainTree, chainId, vault, salt = ZERO32) {
    if (chainTree.epoch !== 0) throw new Error("activation always uses the chain's first key tree");
    if (chainTree.pubSeed !== pubSeedFor(chainSeedOf(seed, chainId), 0)) throw new Error("that key tree is not this chain's");
    const leaf = masterLeafOf(chainId);
    const digest = activationDigest(chainId, vault, chainTree.root, chainTree.pubSeed);
    const { sig, proof } = signDigest(masterSeedOf(seed), masterTree, leaf, digest);
    return { activation: { masterRoot: masterTree.root, masterPubSeed: masterTree.pubSeed, salt, root: chainTree.root, pubSeed: chainTree.pubSeed, leaf }, sig, proof };
}
