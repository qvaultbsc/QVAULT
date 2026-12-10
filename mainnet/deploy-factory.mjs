// Deploy QVaultFactory on BSC mainnet (keys from mainnet/.env), then record QV_FACTORY and deployments/.
//   forge build && node mainnet/deploy-factory.mjs     (refuses if QV_FACTORY is already set and has code)
// createFee = 0. feeTo is immutable: a different fee or recipient needs a new factory.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { ethers } from "ethers";

const ROOT = new URL("..", import.meta.url).pathname;
const envPath = `${ROOT}mainnet/.env`;
const env = Object.fromEntries(readFileSync(envPath, "utf8").split("\n").map((l) => l.match(/^([A-Z_0-9]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const FEE_TO = env.QV_FEE_TO || "0x5A8d91729dCBBe553B4a9592c280DcBbcA578339";
const provider = new ethers.JsonRpcProvider(env.BSC_RPC || "https://bsc-dataseed.bnbchain.org", 56, { staticNetwork: true, cacheTimeout: -1 });
const relayer = new ethers.Wallet(env.QV_DEPLOYER_KEY || env.QV_RELAYER_KEY, provider);   // dedicated deployer key, else the relayer
if ((await provider.getNetwork()).chainId !== 56n) throw new Error("not BSC mainnet");
if (env.QV_FACTORY && (await provider.getCode(env.QV_FACTORY)) !== "0x") { console.log("factory already deployed:", env.QV_FACTORY); process.exit(0); }

const art = JSON.parse(readFileSync(`${ROOT}out/QVaultFactory.sol/QVaultFactory.json`, "utf8"));
const gasPrice = ethers.parseUnits(env.QV_GAS_GWEI || "0.1", "gwei");
const cf = new ethers.ContractFactory(art.abi, art.bytecode.object, relayer);
const txReq = await cf.getDeployTransaction(0n, FEE_TO);
const gas = await provider.estimateGas({ ...txReq, from: relayer.address });
const bal = await provider.getBalance(relayer.address);
console.log(`relayer ${relayer.address} · ${ethers.formatEther(bal)} BNB · deploy gas ${gas} ≈ ${ethers.formatEther(gas * gasPrice)} BNB`);
if (bal < (gas * gasPrice * 12n) / 10n) { console.log("not enough BNB on the deployer wallet: fund it first"); process.exit(1); }

const nonce = await provider.getTransactionCount(relayer.address, "pending");
const addr = ethers.getCreateAddress({ from: relayer.address, nonce });
const raw = await relayer.signTransaction({ ...txReq, nonce, gasLimit: (gas * 12n) / 10n, gasPrice, chainId: 56n, type: 0 });
const hash = await provider.send("eth_sendRawTransaction", [raw]);
console.log("deploy tx", hash, "→", addr);
for (let i = 0; i < 90 && (await provider.getCode(addr)) === "0x"; i++) await new Promise((r) => setTimeout(r, 1000));
if ((await provider.getCode(addr)) === "0x") { console.log("not deployed after 90 s, check", hash); process.exit(1); }
const f = new ethers.Contract(addr, art.abi, provider);
const impl = await f.implementation();
console.log(`QVaultFactory ${addr} · implementation ${impl} · createFee ${await f.createFee()} · feeTo ${await f.feeTo()}`);
appendFileSync(envPath, `QV_FACTORY=${addr}\n`);
mkdirSync(`${ROOT}deployments`, { recursive: true });
writeFileSync(`${ROOT}deployments/QVaultFactory.bsc.json`, JSON.stringify({ chainId: 56, factory: addr, implementation: impl, tx: hash, deployer: relayer.address, createFee: "0", feeTo: FEE_TO, at: new Date().toISOString() }, null, 2));
