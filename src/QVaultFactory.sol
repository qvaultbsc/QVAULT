// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {QVault} from "./QVault.sol";

/// @title QVaultFactory — deploys QVaults as EIP-1167 clones at CREATE2 addresses.
/// @notice No owner. The creation fee and its recipient are fixed at deploy time (fee may be 0).
///         The address only depends on (root, pubSeed, salt), so a client can show / fund the vault
///         address before it exists.
contract QVaultFactory {
    address public immutable implementation;
    uint256 public immutable createFee;
    address payable public immutable feeTo;

    event VaultCreated(address indexed vault, address indexed creator, bytes32 root, bytes32 pubSeed);

    error WrongFee();
    error FeeTransferFailed();
    error CloneFailed();

    constructor(uint256 createFee_, address payable feeTo_) {
        implementation = address(new QVault());
        createFee = createFee_;
        feeTo = feeTo_;
    }

    function create(bytes32 root, bytes32 pubSeed, bytes32 salt) external payable returns (address vault) {
        if (msg.value != createFee) revert WrongFee();
        vault = _clone(implementation, _salt(root, pubSeed, salt));
        QVault(payable(vault)).initialize(root, pubSeed);
        if (createFee > 0) {
            (bool ok,) = feeTo.call{value: createFee}("");
            if (!ok) revert FeeTransferFailed();
        }
        emit VaultCreated(vault, msg.sender, root, pubSeed);
    }

    function predict(bytes32 root, bytes32 pubSeed, bytes32 salt) external view returns (address) {
        return _predict(implementation, _salt(root, pubSeed, salt));
    }

    function _salt(bytes32 root, bytes32 pubSeed, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(root, pubSeed, salt));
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
