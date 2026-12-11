// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {QVault} from "./QVault.sol";
import {WOTS} from "./WOTS.sol";

/// @title QVaultMultichainFactory — one vault address on every EVM chain.
/// @notice Deployed through the deterministic CREATE2 deployer with no constructor arguments, so this
///         factory, and the QVault implementation it creates, sit at the same address on every chain.
///
/// A vault's address depends only on its owner's *master* key tree (masterRoot, masterPubSeed) and a salt.
/// On each chain the vault runs on its own key tree, so no one-time key is ever used on two chains.
/// That chain's tree is chosen by a WOTS signature from the master tree over
/// (chain id, vault address, root, pubSeed), so only the owner can bring the vault up on a chain,
/// while anyone can submit that signed activation and pay its gas.
///
/// The client gives each chain its own master leaf and only ever signs one activation per chain,
/// so no master key signs two different messages.
contract QVaultMultichainFactory {
    bytes32 public constant ACTIVATE_DOMAIN = keccak256("QVault.activate.v1");

    address public immutable implementation;

    struct Activation {
        bytes32 masterRoot;    // identity: the vault address commits to these two and the salt
        bytes32 masterPubSeed;
        bytes32 salt;
        bytes32 root;          // this chain's key tree
        bytes32 pubSeed;
        uint32 leaf;           // the master leaf assigned to this chain
    }

    event VaultCreated(address indexed vault, address indexed creator, bytes32 masterRoot, bytes32 root, bytes32 pubSeed);

    error BadSignature();
    error AlreadyCreated();
    error CloneFailed();

    constructor() {
        implementation = address(new QVault());
    }

    /// @notice The digest the master tree signs to bring `vault` up on this chain with (root, pubSeed).
    function activationDigest(address vault, bytes32 root, bytes32 pubSeed) public view returns (bytes32) {
        return keccak256(abi.encode(ACTIVATE_DOMAIN, block.chainid, vault, root, pubSeed));
    }

    /// @notice Deploys the vault on this chain. Callable by anyone holding the owner's signed activation.
    function create(Activation calldata a, bytes32[67] calldata sig, bytes32[10] calldata proof)
        external
        returns (address vault)
    {
        bytes32 s = _salt(a.masterRoot, a.masterPubSeed, a.salt);
        address predicted = _predict(implementation, s);
        if (predicted.code.length != 0) revert AlreadyCreated();   // fail cheaply instead of a CREATE2 collision
        bytes32 leafHash = WOTS.leafFromSig(a.masterPubSeed, a.leaf, activationDigest(predicted, a.root, a.pubSeed), sig);
        if (WOTS.rootFromProof(leafHash, a.leaf, proof) != a.masterRoot) revert BadSignature();
        vault = _clone(implementation, s);
        QVault(payable(vault)).initialize(a.root, a.pubSeed);
        emit VaultCreated(vault, msg.sender, a.masterRoot, a.root, a.pubSeed);
    }

    /// @notice The vault address for a master tree and salt: the same on every chain.
    function predict(bytes32 masterRoot, bytes32 masterPubSeed, bytes32 salt) external view returns (address) {
        return _predict(implementation, _salt(masterRoot, masterPubSeed, salt));
    }

    function _salt(bytes32 masterRoot, bytes32 masterPubSeed, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(masterRoot, masterPubSeed, salt));
    }

    // EIP-1167 minimal proxy, same bytecode as OpenZeppelin Clones v5.
    function _clone(address impl, bytes32 salt) private returns (address instance) {
        assembly ("memory-safe") {
            mstore(0x00, or(shr(0xe8, shl(0x60, impl)), 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000))
            mstore(0x20, or(shl(0x78, impl), 0x5af43d82803e903d91602b57fd5bf3))
            instance := create2(0, 0x09, 0x37, salt)
        }
        if (instance == address(0)) revert CloneFailed();
    }

    function _predict(address impl, bytes32 salt) private view returns (address predicted) {
        address deployer = address(this);
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(add(ptr, 0x38), deployer)
            mstore(add(ptr, 0x24), 0x5af43d82803e903d91602b57fd5bf3ff)
            mstore(add(ptr, 0x14), impl)
            mstore(ptr, 0x3d602d80600a3d3981f3363d3d373d3d3d363d73)
            mstore(add(ptr, 0x58), salt)
            mstore(add(ptr, 0x78), keccak256(add(ptr, 0x0c), 0x37))
            predicted := and(keccak256(add(ptr, 0x43), 0x55), 0xffffffffffffffffffffffffffffffffffffffff)
        }
    }
}
