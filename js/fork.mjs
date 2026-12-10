// Fork test: a QVault trading on a fork of real BSC (BSC_RPC), signed by the JS signer.
//   forge build && node js/fork.mjs [fourToken] [flapToken]
// Buys and sells from the vault on PancakeSwap V2, four.meme (bonding curve) and Flap (bonding curve),
// plus the safety checks (replay, tampering, client key-reuse guard). Nothing touches mainnet.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { Contract, ContractFactory, Interface, JsonRpcProvider, Wallet, ZeroAddress, ZeroHash, formatEther, formatUnits, parseEther, MaxUint256 } from "ethers";
import { KeyState, newSeed, callAction, rotateAction, signDigest, buildTree, digestOf } from "./qvault.mjs";

const NODE = process.env.BSC_RPC || "https://bsc-dataseed.bnbchain.org";
const FOUR_TOKEN = process.argv[2] || "0x3deb3574c452e1a2fb8eec8a0ea102028493ffff";
const FLAP_TOKEN = process.argv[3] || "0xf32d253212a8dbf9c708c23a1181f9821b267777";
const CAKE = "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const FOUR_TM2 = "0x5c952063c7fc8610FFDB798152D69F0B9550762b";
const FLAP_PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";

const erc20 = new Interface(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)", "function transfer(address,uint256) returns (bool)"]);
const router = new Interface([
    "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
    "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);
const tm2 = new Interface(["function buyTokenAMAP(address token, uint256 funds, uint256 minAmount) payable", "function sellToken(address token, uint256 amount)"]);
const portal = new Interface(["function swapExactInput((address inputToken,address outputToken,uint256 inputAmount,uint256 minOutputAmount,bytes permitData) params) payable returns (uint256)"]);

const art = (f, c) => JSON.parse(readFileSync(new URL(`../out/${f}/${c}.json`, import.meta.url)));
const Factory = art("QVaultFactory.sol", "QVaultFactory");
const Vault = art("QVault.sol", "QVault");

const PORT = 19545 + Math.floor(Math.random() * 500);
const anvil = spawn("anvil", ["--fork-url", NODE, "--chain-id", "56", "--port", String(PORT), "--silent", "--no-rate-limit"], { stdio: "ignore" });
let fails = 0;
const ok = (c, m) => { console.log(c ? "  ✓" : "  ✗", m); if (!c) fails++; };

try {
    const provider = new JsonRpcProvider(`http://127.0.0.1:${PORT}`, 56, { staticNetwork: true, cacheTimeout: -1 });
    for (let i = 0; i < 60; i++) { try { await provider.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
    console.log(`fork of BSC at block ${await provider.getBlockNumber()}`);
    const deployer = Wallet.createRandom().connect(provider); // fresh keys: the well-known anvil accounts carry EIP-7702 sweepers on real BSC
    const relayer = Wallet.createRandom().connect(provider);
    for (const w of [deployer, relayer]) await provider.send("anvil_setBalance", [w.address, "0x" + parseEther("100").toString(16)]);

    const seed = newSeed();
    let t0 = Date.now();
    const keys = new KeyState(seed);
    console.log(`1,024 one-time keys built in ${Date.now() - t0} ms`);

    const factory = await new ContractFactory(Factory.abi, Factory.bytecode.object, deployer).deploy(0n, deployer.address);
    await factory.waitForDeployment();
    const addr = await factory.predict(keys.tree.root, keys.tree.pubSeed, ZeroHash);
    let rc = await (await factory.create(keys.tree.root, keys.tree.pubSeed, ZeroHash)).wait();
    console.log(`vault ${addr}  (create: ${rc.gasUsed} gas)`);
    await (await deployer.sendTransaction({ to: addr, value: parseEther("3") })).wait();
    const vault = new Contract(addr, Vault.abi, relayer);
    const dl = () => BigInt(Math.floor(Date.now() / 1000) + 600);
    const gasRows = [];

    /** sign → simulate (eth_call) → submit, like the bot will. */
    async function run(label, calls, relayerFee = 0n) {
        const leaf = Number(await vault.nextLeaf());
        t0 = Date.now();
        const s = keys.sign(callAction({ calls, leaf, deadline: dl(), relayerFee }), 56n, addr);
        const signMs = Date.now() - t0;
        const [simOk, simRes] = await vault.execute.staticCall(s.action, s.sig, s.proof);
        if (!simOk) { keys.release(s.action, 56n, addr); ok(false, `${label}: simulation failed ${simRes.slice(0, 74)}`); return null; }
        const r = await (await vault.execute(s.action, s.sig, s.proof)).wait();
        if (process.env.DEBUG) console.log("   [dbg]", label, "status", r.status, "gas", r.gasUsed, "events", r.logs.map((l) => { try { return vault.interface.parseLog(l)?.name; } catch { return l.address.slice(0, 8); } }).join(","));
        gasRows.push([label, r.gasUsed, signMs]);
        return { r, s };
    }
    const bal = async (tok) => (tok === ZeroAddress ? provider.getBalance(addr) : new Contract(tok, erc20, provider).balanceOf(addr));

    console.log("\nPancakeSwap V2 — buy & sell CAKE");
    await run("pancake buy 0.2 BNB", [{ target: ROUTER, value: parseEther("0.2"), data: router.encodeFunctionData("swapExactETHForTokensSupportingFeeOnTransferTokens", [0n, [WBNB, CAKE], addr, dl()]) }]);
    const cake = await bal(CAKE);
    ok(cake > 0n, `vault got ${formatEther(cake)} CAKE`);
    let before = await bal(ZeroAddress);
    await run("pancake approve+sell", [
        { target: CAKE, data: erc20.encodeFunctionData("approve", [ROUTER, cake]) },
        { target: ROUTER, data: router.encodeFunctionData("swapExactTokensForETHSupportingFeeOnTransferTokens", [cake, 0n, [CAKE, WBNB], addr, dl()]) },
    ]);
    ok((await bal(CAKE)) === 0n && (await bal(ZeroAddress)) > before, `sold all CAKE, vault BNB ${formatEther(before)} → ${formatEther(await bal(ZeroAddress))}`);

    for (const [name, token, buyCall, sellCalls] of [
        ["four.meme", FOUR_TOKEN,
            (amt) => ({ target: FOUR_TM2, value: amt, data: tm2.encodeFunctionData("buyTokenAMAP", [FOUR_TOKEN, amt, 0n]) }),
            (amt) => [{ target: FOUR_TOKEN, data: erc20.encodeFunctionData("approve", [FOUR_TM2, amt]) }, { target: FOUR_TM2, data: tm2.encodeFunctionData("sellToken", [FOUR_TOKEN, amt]) }]],
        ["Flap", FLAP_TOKEN,
            (amt) => ({ target: FLAP_PORTAL, value: amt, data: portal.encodeFunctionData("swapExactInput", [{ inputToken: ZeroAddress, outputToken: FLAP_TOKEN, inputAmount: amt, minOutputAmount: 0n, permitData: "0x" }]) }),
            (amt) => [{ target: FLAP_TOKEN, data: erc20.encodeFunctionData("approve", [FLAP_PORTAL, amt]) }, { target: FLAP_PORTAL, data: portal.encodeFunctionData("swapExactInput", [{ inputToken: FLAP_TOKEN, outputToken: ZeroAddress, inputAmount: amt, minOutputAmount: 0n, permitData: "0x" }]) }]],
    ]) {
        const sym = await new Contract(token, erc20, provider).symbol().catch(() => "?");
        console.log(`\n${name} — buy & sell ${sym} (${token})`);
        if (!(await run(`${name} buy 0.1 BNB`, [buyCall(parseEther("0.1"))]))) continue;
        const got = await bal(token);
        ok(got > 0n, `vault got ${formatEther(got)} ${sym}`);
        // four.meme sells must be whole multiples of 1e9 units (gwei of token)
        const sellAmt = name === "four.meme" ? (got / 10n ** 9n) * 10n ** 9n : got;
        before = await bal(ZeroAddress);
        if (await run(`${name} approve+sell`, sellCalls(sellAmt))) {
            ok((await bal(ZeroAddress)) > before, `sold, vault BNB ${formatEther(before)} → ${formatEther(await bal(ZeroAddress))}`);
        }
    }

    console.log("\nsafety on the fork");
    const leaf = Number(await vault.nextLeaf());
    const s = keys.sign(callAction({ calls: [{ target: relayer.address, value: parseEther("0.01") }], leaf, deadline: dl(), relayerFee: parseEther("0.0001") }), 56n, addr);
    const rb = await provider.getBalance(relayer.address);
    rc = await (await vault.execute(s.action, s.sig, s.proof)).wait();
    const paidGas = rc.gasUsed * rc.gasPrice;
    const ra = await provider.getBalance(relayer.address);
    ok(ra === rb - paidGas + parseEther("0.0101"), `relayer fee + send paid exactly (got ${formatEther(ra - rb + paidGas)} BNB back, gasPrice ${rc.gasPrice})`);
    try { await vault.execute.staticCall(s.action, s.sig, s.proof); ok(false, "replay"); } catch { ok(true, "replay rejected"); }
    const evil = callAction({ calls: [{ target: relayer.address, value: parseEther("2") }], leaf: leaf + 1, deadline: dl() });
    const forged = signDigest(newSeed(), buildTree(newSeed(), 0), leaf + 1, digestOf(evil, 56n, addr));
    try { await vault.execute.staticCall(evil, forged.sig, forged.proof); ok(false, "forged"); } catch { ok(true, "signature from other keys rejected"); }
    const s2 = keys.sign(callAction({ calls: [{ target: relayer.address, value: parseEther("0.01") }], leaf: leaf + 1, deadline: dl() }), 56n, addr);
    try { await vault.execute.staticCall({ ...s2.action, calls: [{ ...s2.action.calls[0], value: parseEther("2") }] }, s2.sig, s2.proof); ok(false, "tamper"); } catch { ok(true, "tampered amount rejected"); }
    let threw = false;
    try { keys.sign(callAction({ calls: [{ target: relayer.address, value: 1n }], leaf: leaf + 1, deadline: dl() }), 56n, addr); } catch { threw = true; }
    ok(threw, "client refuses to sign a 2nd action with the same key");
    const next = keys.nextTree();
    // leaf+1 was signed (s2) but never sent: re-broadcast it first, as the bot would
    await (await vault.execute(s2.action, s2.sig, s2.proof)).wait();
    const r2 = keys.sign(rotateAction({ nextTree: next, leaf: Number(await vault.nextLeaf()) }), 56n, addr);
    rc = await (await vault.execute(r2.action, r2.sig, r2.proof)).wait();
    gasRows.push(["rotate keys", rc.gasUsed, 0]);
    keys.rotated();
    ok((await vault.epoch()) === 1n, "rotated to a fresh key tree");

    const bnbUsd = Number(process.env.BNB_USD || 460);
    console.log(`\ngas on the fork (cost at 0.05 gwei, BNB $${bnbUsd})`);
    for (const [k, g, ms] of gasRows) {
        const bnb = Number(g) * 0.05e-9;
        console.log(`  ${k.padEnd(24)} ${String(g).padStart(7)} gas  ≈ $${(bnb * bnbUsd).toFixed(4)}${ms ? `   (signed in ${ms} ms)` : ""}`);
    }
    console.log(fails ? `\n${fails} CHECK(S) FAILED` : "\nALL FORK CHECKS PASSED");
    process.exitCode = fails ? 1 : 0;
} catch (e) {
    console.error(e);
    process.exitCode = 1;
} finally {
    anvil.kill();
}
