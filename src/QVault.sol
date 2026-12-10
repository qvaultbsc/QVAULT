// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {WOTS} from "./WOTS.sol";

/// @title QVault — a BSC smart wallet that only acts on a post-quantum (WOTS) signature.
/// @notice No owner, no admin, no upgrade path, no ECDSA anywhere in the authorisation. Anyone may
///         submit (relay) a signed action and pay its gas; the signature binds every field of it, so a
///         relayer — or a quantum attacker holding the relayer's ECDSA key — can only submit exactly
///         what the vault owner signed.
///
/// Actions:
///   CALL   — a batch of calls (target, BNB value, calldata), all-or-nothing: send BNB, transfer a token,
///            approve + swap on PancakeSwap, buy on four.meme / Flap … anything on BSC.
///   ROTATE — switch to a fresh tree of one-time keys.
///
/// One-time keys: each action consumes the next leaf of the key tree (nextLeaf, strictly in order).
/// Once a signature verifies, its leaf is consumed even if the calls fail or the action expired — so a
/// revealed one-time key is never needed again. The client must never sign two different actions with
/// the same leaf; to retry, re-broadcast the same signed action (or sign a new one with the next leaf).
/// The last leaf of a tree (1023) may only ROTATE, and a ROTATE never expires, so a vault can never
/// lock itself out.
contract QVault {
    enum Kind { CALL, ROTATE }

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    struct Action {
        Kind kind;
        Call[] calls;       // CALL: run in order, all-or-nothing
        bytes32 newRoot;    // ROTATE: root of the next key tree
        bytes32 newPubSeed; // ROTATE: public seed of the next key tree
        uint256 relayerFee; // BNB paid to whoever submits it (covers their gas); 0 = none
        uint256 callGas;    // CALL: gas the batch gets; the tx reverts if the relayer gave less (0 = all left)
        uint32 leaf;        // must equal nextLeaf
        uint64 deadline;    // CALL only: unix seconds; past it the leaf is consumed and nothing runs
    }

    bytes32 public constant DOMAIN = keccak256("QVault.v2");

    bytes32 public root;
    bytes32 public pubSeed;
    uint32 public nextLeaf;
    uint32 public epoch;
    bool private initialized;
    bool private locked;

    event Initialized(bytes32 root, bytes32 pubSeed);
    event Deposit(address indexed from, uint256 amount);
    event Executed(uint32 indexed epoch, uint32 indexed leaf, uint256 calls);
    event Failed(uint32 indexed epoch, uint32 indexed leaf, bytes reason);
    event Expired(uint32 indexed epoch, uint32 indexed leaf);
    event Rotated(uint32 indexed epoch, bytes32 root, bytes32 pubSeed);

    error AlreadyInitialized();
    error WrongLeaf();
    error LastLeafIsForRotate();
    error BadSignature();
    error Reentrancy();
    error OnlySelf();
    error InsufficientGas();

    constructor() {
        initialized = true; // the implementation behind the clones can never be used itself
    }

    function initialize(bytes32 root_, bytes32 pubSeed_) external {
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        root = root_;
        pubSeed = pubSeed_;
        emit Initialized(root_, pubSeed_);
    }

    receive() external payable {
        emit Deposit(msg.sender, msg.value);
    }

    /// @notice The digest the owner signs for `a` on this vault and chain.
    function digestOf(Action calldata a) public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, block.chainid, address(this), a));
    }

    /// @notice Verify a WOTS signature for `a` and carry it out. Callable by anyone (relayers).
    /// @return ok     true if the calls ran (or the rotation happened)
    /// @return result the revert data of the failing call when ok is false (for eth_call simulation)
    function execute(Action calldata a, bytes32[67] calldata sig, bytes32[10] calldata proof)
        external
        returns (bool ok, bytes memory result)
    {
        if (locked) revert Reentrancy();
        uint32 leaf = nextLeaf;
        if (a.leaf != leaf) revert WrongLeaf();
        if (leaf == WOTS.LEAVES - 1 && a.kind != Kind.ROTATE) revert LastLeafIsForRotate();

        bytes32 leafHash = WOTS.leafFromSig(pubSeed, leaf, digestOf(a), sig);
        if (WOTS.rootFromProof(leafHash, leaf, proof) != root) revert BadSignature();

        // ── the signature is valid: this leaf is spent from here on, whatever happens below ──
        uint32 ep = epoch;
        nextLeaf = leaf + 1;
        locked = true;

        if (a.relayerFee > 0) {
            (bool paid,) = msg.sender.call{value: a.relayerFee}("");
            paid; // a relayer that can't take BNB simply isn't paid
        }

        if (a.kind == Kind.ROTATE) {
            root = a.newRoot;
            pubSeed = a.newPubSeed;
            nextLeaf = 0;
            epoch = ep + 1;
            emit Rotated(ep + 1, a.newRoot, a.newPubSeed);
            ok = true;
        } else if (block.timestamp > a.deadline) {
            emit Expired(ep, leaf);
            result = bytes("expired");
        } else {
            // The signer fixes the batch's gas: a relayer (or eth_estimateGas) that sends too little gets a
            // reverted tx instead of a "successful" one where the swap ran out of gas and the key was burnt.
            if (a.callGas > 0 && gasleft() < a.callGas + a.callGas / 63 + 30_000) revert InsufficientGas();
            uint256 gasBefore = gasleft();
            try this.runCalls{gas: a.callGas > 0 ? a.callGas : gasBefore}(a.calls) {
                ok = true;
                emit Executed(ep, leaf, a.calls.length);
            } catch (bytes memory reason) {
                // Out of gas inside the batch (EIP-150 leaves the caller 1/64): revert the whole tx so a
                // relayer (or eth_estimateGas) can't burn a key by sending too little gas.
                if (gasleft() <= gasBefore / 63) revert InsufficientGas();
                result = reason;
                emit Failed(ep, leaf, reason);
            }
        }
        locked = false;
    }

    /// @dev Only reachable from execute() (through this.runCalls), so the batch is all-or-nothing.
    function runCalls(Call[] calldata calls) external {
        if (msg.sender != address(this)) revert OnlySelf();
        for (uint256 i; i < calls.length; ++i) {
            (bool s, bytes memory r) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!s) {
                assembly ("memory-safe") {
                    revert(add(r, 0x20), mload(r))
                }
            }
        }
    }

    /// @notice One-time keys left in the current tree (the last one is reserved for ROTATE).
    function keysLeft() external view returns (uint256) {
        return WOTS.LEAVES - 1 - nextLeaf;
    }

    // Safe-transfer callbacks, so NFTs / ERC-1155 can be received too.
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x150b7a02;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return 0xf23a6e61;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external pure returns (bytes4)
    {
        return 0xbc197c81;
    }
}
