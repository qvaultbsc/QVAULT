// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title WOTS — Winternitz one-time signatures (w = 16) over keccak256, with a Merkle tree of keys.
/// @notice Hash-based, so Shor's algorithm (which breaks ECDSA) does not apply. Grover only halves the
///         keccak256 security level (256 → 128 bits).
///
/// Scheme (the JS signer in js/qvault.mjs implements the exact same thing):
///   message digest m (256 bits) → 64 base-16 digits d[0..63], most significant nibble first
///   checksum c = Σ (15 − d[i]) ≤ 960 → 3 more digits d[64..66] (big-endian)          ⇒ L = 67 chains
///   chain step  F(x, leaf, i, s) = keccak256(pubSeed ‖ uint256(leaf << 16 | i << 8 | s) ‖ x)
///   public key  pk[i] = F applied for s = 0..14 on sk[i]          (15 steps)
///   signature   sig[i] = F applied for s = 0..d[i]-1 on sk[i]     (d[i] steps)
///   verify      pk[i] = F applied for s = d[i]..14 on sig[i]
///   leaf hash   = keccak256(pk[0] ‖ … ‖ pk[66])                   (2,144 bytes in)
///   tree        node = keccak256(left ‖ right), height 10 → 1,024 one-time keys per root
library WOTS {
    uint256 internal constant L = 67;
    uint256 internal constant W_MAX = 15;
    uint256 internal constant HEIGHT = 10;
    uint256 internal constant LEAVES = 1 << HEIGHT;

    /// @dev The 67 base-16 digits (message + checksum) of a digest.
    function digits(bytes32 digest) internal pure returns (uint256[L] memory d) {
        uint256 m = uint256(digest);
        uint256 csum;
        for (uint256 i; i < 64; ++i) {
            uint256 v = (m >> (252 - 4 * i)) & 0x0f;
            d[i] = v;
            csum += W_MAX - v;
        }
        d[64] = (csum >> 8) & 0x0f;
        d[65] = (csum >> 4) & 0x0f;
        d[66] = csum & 0x0f;
    }

    /// @dev Runs chain i of `leaf` from step `from` up to (not including) step `to`.
    function chain(bytes32 pubSeed, uint256 leaf, uint256 i, bytes32 x, uint256 from, uint256 to)
        internal pure returns (bytes32 out)
    {
        assembly ("memory-safe") {
            let buf := mload(0x40)
            mstore(buf, pubSeed)
            let adrs := or(shl(16, leaf), shl(8, i))
            out := x
            for { let s := from } lt(s, to) { s := add(s, 1) } {
                mstore(add(buf, 0x20), or(adrs, s))
                mstore(add(buf, 0x40), out)
                out := keccak256(buf, 0x60)
            }
        }
    }

    /// @dev Recomputes the leaf hash (hash of the WOTS public key) a signature claims.
    function leafFromSig(bytes32 pubSeed, uint256 leaf, bytes32 digest, bytes32[L] calldata sig)
        internal pure returns (bytes32 leafHash)
    {
        uint256[L] memory d = digits(digest);
        bytes32[L] memory pk;
        for (uint256 i; i < L; ++i) {
            pk[i] = chain(pubSeed, leaf, i, sig[i], d[i], W_MAX);
        }
        assembly ("memory-safe") {
            leafHash := keccak256(pk, 2144) // 67 * 32
        }
    }

    /// @dev Root of the tree, given a leaf hash, its index and the 10 sibling hashes bottom-up.
    function rootFromProof(bytes32 node, uint256 index, bytes32[HEIGHT] calldata proof)
        internal pure returns (bytes32)
    {
        for (uint256 h; h < HEIGHT; ++h) {
            bytes32 sib = proof[h];
            assembly ("memory-safe") {
                switch and(index, 1)
                case 0 { mstore(0x00, node) mstore(0x20, sib) }
                default { mstore(0x00, sib) mstore(0x20, node) }
                node := keccak256(0x00, 0x40)
            }
            index >>= 1;
        }
        return node;
    }
}
