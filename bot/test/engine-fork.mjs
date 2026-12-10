// Engine on a fork of BSC: deploy the factory, create a vault, buy + sell on Flap and four.meme, withdraw.
//   forge build && BSC_RPC=<archive-capable BSC RPC> node bot/test/engine-fork.mjs
// No BlockRazor: nothing signed here can reach mainnet.
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import crypto from "node:crypto";
import { tmpdir } from "node:os";
import { ethers } from "ethers";
import { openStore } from "../store.mjs";
import { createEngine } from "../engine.mjs";
import { makeProvider, routeOf, buyCalls, sellCalls, tokenInfo } from "../chain.mjs";
const IDX = process.env.QV_INDEX_DB || "";
const PORT = 24545 + Math.floor(Math.random() * 400);
const anvil = spawn("anvil", ["--fork-url", process.env.BSC_RPC || "https://bsc-dataseed.bnbchain.org", "--chain-id", "56", "--port", String(PORT), "--silent", "--no-rate-limit", "--base-fee", "0"], { stdio: "ignore" });
const provider = makeProvider(`http://127.0.0.1:${PORT}`);
for (let i = 0; i < 60; i++) { try { await provider.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
const ok = (c, m) => console.log(c ? "  ✓" : "  ✗", m);
try {
  const art = JSON.parse(readFileSync(new URL("../../out/QVaultFactory.sol/QVaultFactory.json", import.meta.url)));
  const relayer = ethers.Wallet.createRandom().connect(provider);
  await provider.send("anvil_setBalance", [relayer.address, "0x" + ethers.parseEther("10").toString(16)]);
  const f = await new ethers.ContractFactory(art.abi, art.bytecode.object, relayer).deploy(0n, relayer.address);
  await f.waitForDeployment();
  const dbPath = `${tmpdir()}/qv-test-${Date.now()}.db`;
  const store = openStore(dbPath, crypto.randomBytes(32).toString("hex"));
  const engine = createEngine({ provider, relayerKey: relayer.privateKey, factory: await f.getAddress(), store, gasGwei: "0.1", blockrazor: null });
  let t = Date.now();
  const { vault, words } = await engine.createVault(1);
  ok((await provider.getCode(vault)) !== "0x", `vault created ${vault} in ${Date.now() - t} ms (${words.split(" ").length} words)`);
  await provider.send("anvil_setBalance", [vault, "0x" + ethers.parseEther("2").toString(16)]);
  for (const [label, token] of [["Flap", "0xd0fc2b2504a6a170ee583fd90aad96b70e597777"], ["four.meme curve", "0x12ae8bab99f9713d6806b826d0af11ff58ebffff"], ["four.meme migrated", "0x6740a97e4a9e95d20bdb67f96c90dfe69dc9ffff"]]) {
    const route = await routeOf(provider, token, IDX);
    t = Date.now();
    const b = buyCalls(route, token, vault, ethers.parseEther("0.1"));
    const r1 = await engine.run(1, b.calls, { callGas: b.callGas, label: "buy" });
    const held = (await tokenInfo(provider, token, vault)).bal;
    ok(r1.ok && held > 0n, `${label}: buy ${r1.ok ? "landed" : r1.reason} in ${Date.now() - t} ms, holds ${ethers.formatEther(held)}`);
    const before = await provider.getBalance(vault);
    const s = sellCalls(route, token, vault, held);
    const r2 = await engine.run(1, s.calls, { callGas: s.callGas, label: "sell" });
    const left = (await tokenInfo(provider, token, vault)).bal;
    ok(r2.ok && left < held / 1000n, `${label}: sell ${r2.ok ? "landed" : r2.reason}, +${ethers.formatEther((await provider.getBalance(vault)) - before)} BNB`);
  }
  // a failing simulation must free the key (never broadcast)
  const st0 = await engine.status(1);
  const bad = await engine.run(1, [{ target: "0xd0fc2b2504a6a170ee583fd90aad96b70e597777", value: 0n, data: "0xdeadbeef" }], { callGas: 200000n });
  const st1 = await engine.status(1);
  ok(!bad.ok && st0.keysLeft === st1.keysLeft, `bad call refused in simulation (${bad.reason}), no key spent`);
  const to = ethers.Wallet.createRandom().address;
  const w = await engine.run(1, [{ target: to, value: ethers.parseEther("0.5"), data: "0x" }], { callGas: 100000n, label: "withdraw" });
  ok(w.ok && (await provider.getBalance(to)) === ethers.parseEther("0.5"), "withdraw 0.5 BNB");
  // import on a "new account" from the 24 words restores the same vault + key position
  store.removeUser(1);
  const imp = await engine.importVault(2, words);
  ok(imp.vault === vault, `import from 24 words → same vault`);
  const w2 = await engine.run(2, [{ target: to, value: ethers.parseEther("0.1"), data: "0x" }], { callGas: 100000n });
  ok(w2.ok, "imported vault can act right away (no key reused)");
  console.log("relayer spent", ethers.formatEther(ethers.parseEther("10") - (await provider.getBalance(relayer.address))), "BNB net (fees paid back by the vault)");
  rmSync(dbPath, { force: true });
} catch (e) { console.error(e); process.exitCode = 1; } finally { anvil.kill(); }
