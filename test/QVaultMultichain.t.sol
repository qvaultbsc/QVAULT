// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {QVault} from "../src/QVault.sol";
import {QVaultMultichainFactory} from "../src/QVaultMultichainFactory.sol";
import {KeyTree} from "./QVault.t.sol";

contract QVaultMultichainTest is Test {
    QVaultMultichainFactory factory;
    KeyTree master;
    KeyTree bscKeys;
    KeyTree baseKeys;
    bytes32 constant SALT = bytes32(0);
    uint32 constant BSC_LEAF = 0;
    uint32 constant BASE_LEAF = 2;
    address relayer = address(0xBEEF);
    address payable alice = payable(address(0xA11CE));

    function setUp() public {
        factory = new QVaultMultichainFactory();
        master = new KeyTree(keccak256("master seed"), keccak256("master pubSeed"));
        bscKeys = new KeyTree(keccak256("bsc seed"), keccak256("bsc pubSeed"));
        baseKeys = new KeyTree(keccak256("base seed"), keccak256("base pubSeed"));
    }

    function _activation(KeyTree chainKeys, uint32 leaf) internal view returns (QVaultMultichainFactory.Activation memory a) {
        a = QVaultMultichainFactory.Activation(master.root(), master.pubSeed(), SALT, chainKeys.root(), chainKeys.pubSeed(), leaf);
    }

    function _activate(KeyTree chainKeys, uint32 leaf) internal returns (address) {
        QVaultMultichainFactory.Activation memory a = _activation(chainKeys, leaf);
        address predicted = factory.predict(a.masterRoot, a.masterPubSeed, a.salt);
        (bytes32[67] memory sig, bytes32[10] memory proof) =
            master.sign(leaf, factory.activationDigest(predicted, a.root, a.pubSeed));
        vm.prank(relayer);
        return factory.create(a, sig, proof);
    }

    function test_same_address_on_every_chain_with_its_own_keys() public {
        address predicted = factory.predict(master.root(), master.pubSeed(), SALT);
        uint256 snap = vm.snapshotState();

        vm.chainId(56);
        address onBsc = _activate(bscKeys, BSC_LEAF);
        assertEq(onBsc, predicted);
        assertEq(QVault(payable(onBsc)).root(), bscKeys.root());

        vm.revertToState(snap);
        vm.chainId(8453);
        address onBase = _activate(baseKeys, BASE_LEAF);
        assertEq(onBase, predicted, "same address");
        assertEq(QVault(payable(onBase)).root(), baseKeys.root(), "own key tree");
    }

    function test_activation_from_another_chain_is_rejected() public {
        vm.chainId(56);
        QVaultMultichainFactory.Activation memory a = _activation(bscKeys, BSC_LEAF);
        address predicted = factory.predict(a.masterRoot, a.masterPubSeed, a.salt);
        (bytes32[67] memory sig, bytes32[10] memory proof) =
            master.sign(BSC_LEAF, factory.activationDigest(predicted, a.root, a.pubSeed));
        vm.chainId(8453);
        vm.expectRevert(QVaultMultichainFactory.BadSignature.selector);
        factory.create(a, sig, proof);
    }

    function test_swapping_the_chain_keys_is_rejected() public {
        vm.chainId(56);
        QVaultMultichainFactory.Activation memory a = _activation(bscKeys, BSC_LEAF);
        address predicted = factory.predict(a.masterRoot, a.masterPubSeed, a.salt);
        (bytes32[67] memory sig, bytes32[10] memory proof) =
            master.sign(BSC_LEAF, factory.activationDigest(predicted, a.root, a.pubSeed));
        KeyTree attacker = new KeyTree(keccak256("attacker"), keccak256("attacker pubSeed"));
        a.root = attacker.root();
        a.pubSeed = attacker.pubSeed();
        vm.expectRevert(QVaultMultichainFactory.BadSignature.selector);
        factory.create(a, sig, proof);
    }

    function test_other_master_tree_cannot_claim_the_address() public {
        vm.chainId(56);
        KeyTree attacker = new KeyTree(keccak256("attacker"), master.pubSeed());
        QVaultMultichainFactory.Activation memory a = _activation(bscKeys, BSC_LEAF);
        address predicted = factory.predict(a.masterRoot, a.masterPubSeed, a.salt);
        (bytes32[67] memory sig, bytes32[10] memory proof) =
            attacker.sign(BSC_LEAF, factory.activationDigest(predicted, a.root, a.pubSeed));
        vm.expectRevert(QVaultMultichainFactory.BadSignature.selector);
        factory.create(a, sig, proof);
    }

    function test_wrong_leaf_is_rejected() public {
        vm.chainId(56);
        QVaultMultichainFactory.Activation memory a = _activation(bscKeys, BSC_LEAF);
        address predicted = factory.predict(a.masterRoot, a.masterPubSeed, a.salt);
        (bytes32[67] memory sig, bytes32[10] memory proof) =
            master.sign(BSC_LEAF, factory.activationDigest(predicted, a.root, a.pubSeed));
        a.leaf = 1;
        vm.expectRevert(QVaultMultichainFactory.BadSignature.selector);
        factory.create(a, sig, proof);
    }

    function test_second_activation_on_the_same_chain_reverts() public {
        vm.chainId(56);
        _activate(bscKeys, BSC_LEAF);
        QVaultMultichainFactory.Activation memory a = _activation(bscKeys, BSC_LEAF);
        address predicted = factory.predict(a.masterRoot, a.masterPubSeed, a.salt);
        (bytes32[67] memory sig, bytes32[10] memory proof) =
            master.sign(BSC_LEAF, factory.activationDigest(predicted, a.root, a.pubSeed));
        vm.expectRevert(QVaultMultichainFactory.AlreadyCreated.selector);
        factory.create(a, sig, proof);
    }

    function test_funds_sent_before_activation_are_usable_after() public {
        vm.chainId(8453);
        address predicted = factory.predict(master.root(), master.pubSeed(), SALT);
        vm.deal(predicted, 1 ether);                       // someone pays the address before it exists
        QVault vault = QVault(payable(_activate(baseKeys, BASE_LEAF)));
        QVault.Call[] memory cs = new QVault.Call[](1);
        cs[0] = QVault.Call(alice, 0.4 ether, "");
        QVault.Action memory act;
        act.kind = QVault.Kind.CALL;
        act.calls = cs;
        act.deadline = uint64(block.timestamp + 600);
        (bytes32[67] memory sig, bytes32[10] memory proof) = baseKeys.sign(0, vault.digestOf(act));
        (bool ok,) = vault.execute(act, sig, proof);
        assertTrue(ok);
        assertEq(alice.balance, 0.4 ether);
    }

    function test_master_keys_cannot_sign_vault_actions() public {
        vm.chainId(8453);
        QVault vault = QVault(payable(_activate(baseKeys, BASE_LEAF)));
        vm.deal(address(vault), 1 ether);
        QVault.Call[] memory cs = new QVault.Call[](1);
        cs[0] = QVault.Call(alice, 1 ether, "");
        QVault.Action memory act;
        act.kind = QVault.Kind.CALL;
        act.calls = cs;
        act.deadline = uint64(block.timestamp + 600);
        (bytes32[67] memory sig, bytes32[10] memory proof) = master.sign(0, vault.digestOf(act));
        vm.expectRevert(QVault.BadSignature.selector);
        vault.execute(act, sig, proof);
    }

    function test_gas() public {
        vm.chainId(56);
        uint256 g = gasleft();
        new QVaultMultichainFactory();
        emit log_named_uint("deploy factory + implementation", g - gasleft());
        QVaultMultichainFactory.Activation memory a = _activation(bscKeys, BSC_LEAF);
        address predicted = factory.predict(a.masterRoot, a.masterPubSeed, a.salt);
        (bytes32[67] memory sig, bytes32[10] memory proof) =
            master.sign(BSC_LEAF, factory.activationDigest(predicted, a.root, a.pubSeed));
        g = gasleft();
        factory.create(a, sig, proof);
        emit log_named_uint("create (activation)", g - gasleft());
    }
}
