// Build the Quantum Vault extension: dist/chromium and dist/firefox, plus a zip of each.
//   node extension/build.mjs
// Copies src/, the signer (js/qvault.mjs) with its imports pointed at bundled vendor files, ethers and @noble/hashes.
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const ROOT = new URL("..", import.meta.url).pathname;
const SRC = `${ROOT}extension/src/`;
const DIST = `${ROOT}extension/dist/`;
const NM = `${ROOT}node_modules/`;
const version = JSON.parse(readFileSync(`${SRC}manifest.json`, "utf8")).version;

function bundle(target) {
    const out = `${DIST}${target}/`;
    rmSync(out, { recursive: true, force: true });
    cpSync(SRC, out, { recursive: true });
    mkdirSync(`${out}lib`, { recursive: true }); mkdirSync(`${out}vendor/noble`, { recursive: true });
    writeFileSync(`${out}lib/qvault.mjs`, readFileSync(`${ROOT}js/qvault.mjs`, "utf8")
        .replace('from "@noble/hashes/sha3"', 'from "../vendor/noble/sha3.js"').replace('from "ethers"', 'from "../vendor/ethers.min.js"'));
    writeFileSync(`${out}lib/chains.mjs`, readFileSync(`${ROOT}js/chains.mjs`, "utf8"));
    cpSync(`${NM}ethers/dist/ethers.min.js`, `${out}vendor/ethers.min.js`);
    cpSync(`${NM}ethers/LICENSE.md`, `${out}vendor/ethers.LICENSE.md`);
    for (const f of ["sha3.js", "_u64.js", "utils.js", "crypto.js"])
        writeFileSync(`${out}vendor/noble/${f}`, readFileSync(`${NM}@noble/hashes/esm/${f}`, "utf8").replace(/from ['"]@noble\/hashes\/crypto['"]/, 'from "./crypto.js"'));
    cpSync(`${NM}@noble/hashes/LICENSE`, `${out}vendor/noble/LICENSE`);
    if (target === "firefox") {
        const m = JSON.parse(readFileSync(`${out}manifest.json`, "utf8"));
        m.background = { scripts: ["background.js"], type: "module" };
        m.browser_specific_settings = { gecko: {
            id: "wallet@qvault.finance", strict_min_version: "128.0",
            // Required by AMO for new add-ons. Matches the Chrome disclosure: the vault address and signed
            // transactions go to the relayer, and the server sees the IP address (rate limiting, in memory).
            data_collection_permissions: { required: ["financialAndPaymentInfo", "locationInfo"] },
        } };
        writeFileSync(`${out}manifest.json`, JSON.stringify(m, null, 2));
    }
    const zip = `${DIST}quantum-vault-${target}-${version}.zip`;
    rmSync(zip, { force: true });
    execFileSync("zip", ["-qr", zip, "."], { cwd: out });
    return zip;
}

if (!existsSync(`${SRC}icons/128.png`)) throw new Error("icons missing in extension/src/icons");
mkdirSync(DIST, { recursive: true });
// "chromium" = Chrome, Edge, Brave, Opera, Vivaldi, Arc (Windows, macOS, Linux); "firefox" = Firefox 128+
for (const t of ["chromium", "firefox"]) console.log("built", bundle(t));
