// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {WOTS} from "../src/WOTS.sol";
import {QVault} from "../src/QVault.sol";
import {QVaultFactory} from "../src/QVaultFactory.sol";

/// Signer side of the scheme in Solidity (mirror of js/qvault.mjs), used only by the tests.
contract KeyTree {
    bytes32 public immutable seed;
    bytes32 public immutable pubSeed;
    bytes32[][] internal levels; // levels[0] = leaf hashes, levels[10] = [root]

    constructor(bytes32 seed_, bytes32 pubSeed_) {
        seed = seed_;
        pubSeed = pubSeed_;
        bytes32[] memory lvl = new bytes32[](WOTS.LEAVES);
        for (uint256 j; j < WOTS.LEAVES; ++j) {
            bytes32[67] memory pk;
            for (uint256 i; i < WOTS.L; ++i) {
                pk[i] = WOTS.chain(pubSeed_, j, i, sk(j, i), 0, WOTS.W_MAX);
            }
            lvl[j] = keccak256(abi.encodePacked(pk));
        }
        levels.push(lvl);
        while (lvl.length > 1) {
            bytes32[] memory up = new bytes32[](lvl.length / 2);
            for (uint256 k; k < up.length; ++k) up[k] = keccak256(abi.encodePacked(lvl[2 * k], lvl[2 * k + 1]));
            levels.push(up);
            lvl = up;
        }
    }

    function sk(uint256 leaf, uint256 i) public view returns (bytes32) {
        return keccak256(abi.encode(seed, pubSeed, (leaf << 8) | i));
    }

    function root() external view returns (bytes32) {
        return levels[WOTS.HEIGHT][0];
    }

    function sign(uint256 leaf, bytes32 digest)
        external view returns (bytes32[67] memory sig, bytes32[10] memory proof)
    {
        uint256[67] memory d = WOTS.digits(digest);
        for (uint256 i; i < WOTS.L; ++i) sig[i] = WOTS.chain(pubSeed, leaf, i, sk(leaf, i), 0, d[i]);
        uint256 idx = leaf;
        for (uint256 h; h < WOTS.HEIGHT; ++h) {
            proof[h] = levels[h][idx ^ 1];
            idx >>= 1;
        }
    }
}

contract MockToken {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function transfer(address to, uint256 a) external returns (bool) {
        require(balanceOf[msg.sender] >= a, "balance");
        balanceOf[msg.sender] -= a;
        balanceOf[to] += a;
        return true;
    }
}

contract Reenterer {
    QVault public vault;
    bytes public payload;
    function arm(QVault v, bytes calldata p) external { vault = v; payload = p; }
    receive() external payable {
        (bool ok, bytes memory r) = address(vault).call(payload); // must hit Reentrancy
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
    }
}

contract QVaultTest is Test {
    QVaultFactory factory;
    QVault vault;
    KeyTree keys;
    address payable feeTo = payable(address(0xFEE));
    address relayer = address(0xBEEF);
    address payable alice = payable(address(0xA11CE));
    uint256 constant FEE = 0.01 ether;

    function setUp() public {
        factory = new QVaultFactory(FEE, feeTo);
        keys = new KeyTree(keccak256("test seed"), keccak256("test pubSeed"));
        address predicted = factory.predict(keys.root(), keys.pubSeed(), bytes32(uint256(1)));
        vault = QVault(payable(factory.create{value: FEE}(keys.root(), keys.pubSeed(), bytes32(uint256(1)))));
        assertEq(address(vault), predicted, "predict");
        vm.deal(address(vault), 10 ether);
    }

    /* ── helpers ── */
    function _bnb(address to, uint256 amount) internal pure returns (QVault.Call memory) {
        return QVault.Call(to, amount, "");
    }
    function _tok(MockToken t, address to, uint256 amount) internal pure returns (QVault.Call memory) {
        return QVault.Call(address(t), 0, abi.encodeCall(MockToken.transfer, (to, amount)));
    }
    function _one(QVault.Call memory c) internal pure returns (QVault.Call[] memory cs) {
        cs = new QVault.Call[](1);
        cs[0] = c;
    }
    function _act(QVault.Call[] memory cs, uint32 leaf) internal view returns (QVault.Action memory a) {
        a.kind = QVault.Kind.CALL;
        a.calls = cs;
        a.leaf = leaf;
        a.deadline = uint64(block.timestamp + 600);
    }
    function _rotate(KeyTree next, uint32 leaf) internal view returns (QVault.Action memory a) {
        a.kind = QVault.Kind.ROTATE;
        a.newRoot = next.root();
        a.newPubSeed = next.pubSeed();
        a.leaf = leaf;
    }
    function _signed(QVault.Action memory a) internal view returns (bytes32[67] memory, bytes32[10] memory) {
        return keys.sign(a.leaf, vault.digestOf(a));
    }

    /* ── tests ── */
    function test_factory_fee_and_init() public {
        assertEq(feeTo.balance, FEE);
        assertEq(vault.root(), keys.root());
        vm.expectRevert(QVault.AlreadyInitialized.selector);
        vault.initialize(bytes32(0), bytes32(0));
        QVault impl = QVault(payable(factory.implementation()));
        vm.expectRevert(QVault.AlreadyInitialized.selector);
        impl.initialize(bytes32(0), bytes32(0));
        vm.expectRevert(QVaultFactory.WrongFee.selector);
        factory.create{value: 0}(bytes32(uint256(7)), bytes32(0), bytes32(0));
    }

    function test_send_bnb_by_any_relayer_and_fee_paid() public {
        QVault.Action memory a = _act(_one(_bnb(alice, 1.5 ether)), 0);
        a.relayerFee = 0.0002 ether;
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(a);
        vm.prank(relayer);
        uint256 g = gasleft();
        (bool ok,) = vault.execute(a, sig, proof);
        emit log_named_uint("gas: execute (1 BNB send)", g - gasleft());
        assertTrue(ok);
        assertEq(alice.balance, 1.5 ether);
        assertEq(relayer.balance, 0.0002 ether);
        assertEq(vault.nextLeaf(), 1);
        assertEq(vault.keysLeft(), 1022);
    }

    function test_replay_rejected() public {
        QVault.Action memory a = _act(_one(_bnb(alice, 1 ether)), 0);
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(a);
        vault.execute(a, sig, proof);
        vm.expectRevert(QVault.WrongLeaf.selector);
        vault.execute(a, sig, proof);
        assertEq(alice.balance, 1 ether);
    }

    function test_tampered_action_rejected() public {
        QVault.Action memory a = _act(_one(_bnb(alice, 1 ether)), 0);
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(a);
        a.calls[0].target = relayer; // relayer tries to redirect the funds
        vm.expectRevert(QVault.BadSignature.selector);
        vault.execute(a, sig, proof);
        a.calls[0].target = alice;
        a.calls[0].value = 9 ether; // or raise the amount
        vm.expectRevert(QVault.BadSignature.selector);
        vault.execute(a, sig, proof);
        a.calls[0].value = 1 ether;
        a.relayerFee = 1 ether; // or pay itself a fee
        vm.expectRevert(QVault.BadSignature.selector);
        vault.execute(a, sig, proof);
        a.relayerFee = 0;
        sig[3] = bytes32(uint256(sig[3]) ^ 1); // or flip a bit
        vm.expectRevert(QVault.BadSignature.selector);
        vault.execute(a, sig, proof);
        assertEq(vault.nextLeaf(), 0);
    }

    function test_signature_from_other_tree_rejected() public {
        KeyTree other = new KeyTree(keccak256("attacker"), keys.pubSeed());
        QVault.Action memory a = _act(_one(_bnb(alice, 1 ether)), 0);
        (bytes32[67] memory sig, bytes32[10] memory proof) = other.sign(0, vault.digestOf(a));
        vm.expectRevert(QVault.BadSignature.selector);
        vault.execute(a, sig, proof);
    }

    function test_batch_is_all_or_nothing_and_failure_consumes_leaf() public {
        MockToken t = new MockToken();
        t.mint(address(vault), 1000);
        QVault.Call[] memory cs = new QVault.Call[](2);
        cs[0] = _bnb(alice, 1 ether);
        cs[1] = _tok(t, alice, 400);
        QVault.Action memory a = _act(cs, 0);
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(a);
        (bool ok,) = vault.execute(a, sig, proof);
        assertTrue(ok);
        assertEq(alice.balance, 1 ether);
        assertEq(t.balanceOf(alice), 400);

        cs[1] = _tok(t, alice, 5000); // more than the vault holds → the whole batch rolls back
        a = _act(cs, 1);
        (sig, proof) = _signed(a);
        bytes memory reason;
        (ok, reason) = vault.execute(a, sig, proof);
        assertFalse(ok);
        assertEq(reason, abi.encodeWithSignature("Error(string)", "balance"));
        assertEq(alice.balance, 1 ether, "BNB send rolled back too");
        assertEq(t.balanceOf(alice), 400);
        assertEq(vault.nextLeaf(), 2, "revealed key is spent");
    }

    function test_expired_consumes_leaf_runs_nothing() public {
        QVault.Action memory a = _act(_one(_bnb(alice, 1 ether)), 0);
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(a);
        vm.warp(block.timestamp + 601);
        (bool ok,) = vault.execute(a, sig, proof);
        assertFalse(ok);
        assertEq(alice.balance, 0);
        assertEq(vault.nextLeaf(), 1);
    }

    function test_rotate_then_use_new_tree() public {
        KeyTree next = new KeyTree(keccak256("test seed"), keccak256("pubSeed epoch 1"));
        QVault.Action memory r = _rotate(next, 0);
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(r);
        vault.execute(r, sig, proof); // deadline 0: a ROTATE never expires
        assertEq(vault.root(), next.root());
        assertEq(vault.epoch(), 1);
        assertEq(vault.nextLeaf(), 0);

        QVault.Action memory a = _act(_one(_bnb(alice, 2 ether)), 0);
        (sig, proof) = keys.sign(0, vault.digestOf(a)); // old tree: refused
        vm.expectRevert(QVault.BadSignature.selector);
        vault.execute(a, sig, proof);
        (sig, proof) = next.sign(0, vault.digestOf(a)); // new tree: accepted
        vault.execute(a, sig, proof);
        assertEq(alice.balance, 2 ether);
    }

    function test_last_leaf_is_rotate_only() public {
        bytes32 slot2 = vm.load(address(vault), bytes32(uint256(2)));
        vm.store(address(vault), bytes32(uint256(2)), bytes32((uint256(slot2) & ~uint256(0xffffffff)) | 1023));
        assertEq(vault.nextLeaf(), 1023);
        assertEq(vault.keysLeft(), 0);

        QVault.Action memory a = _act(_one(_bnb(alice, 1 ether)), 1023);
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(a);
        vm.expectRevert(QVault.LastLeafIsForRotate.selector);
        vault.execute(a, sig, proof);

        KeyTree next = new KeyTree(keccak256("s2"), keccak256("p2"));
        QVault.Action memory r = _rotate(next, 1023);
        (sig, proof) = _signed(r);
        vault.execute(r, sig, proof);
        assertEq(vault.root(), next.root());
        assertEq(vault.nextLeaf(), 0);
    }

    function test_reentrancy_blocked() public {
        Reenterer evil = new Reenterer();
        QVault.Action memory b = _act(_one(_bnb(address(evil), 1 ether)), 1);
        (bytes32[67] memory sig2, bytes32[10] memory proof2) = _signed(b);
        evil.arm(vault, abi.encodeCall(QVault.execute, (b, sig2, proof2)));

        QVault.Action memory a = _act(_one(_bnb(address(evil), 1 ether)), 0);
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(a);
        (bool ok, bytes memory reason) = vault.execute(a, sig, proof);
        assertFalse(ok);
        assertEq(reason, abi.encodeWithSelector(QVault.Reentrancy.selector));
        assertEq(address(evil).balance, 0);
        assertEq(address(vault).balance, 10 ether);
        assertEq(vault.nextLeaf(), 1);
    }

    function test_too_little_gas_reverts_instead_of_burning_the_key() public {
        QVault.Action memory a = _act(_one(_bnb(alice, 1 ether)), 0);
        a.callGas = 2_000_000;
        (bytes32[67] memory sig, bytes32[10] memory proof) = _signed(a);
        vm.expectRevert(QVault.InsufficientGas.selector);
        vault.execute{gas: 1_500_000}(a, sig, proof);
        assertEq(vault.nextLeaf(), 0, "key not spent");
        (bool ok,) = vault.execute{gas: 3_000_000}(a, sig, proof);
        assertTrue(ok);
        assertEq(alice.balance, 1 ether);
    }

    function test_runCalls_only_from_itself() public {
        vm.expectRevert(QVault.OnlySelf.selector);
        vault.runCalls(_one(_bnb(alice, 1 ether)));
    }

    function test_deposit() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(vault).call{value: 1 ether}("");
        assertTrue(ok);
        assertEq(address(vault).balance, 11 ether);
    }
}
