// Chain side of the QVault bot: provider, BNB price, token info, trade routes (buy/sell calls), BlockRazor submit.
// Routes were checked on a fork of BSC with real holders (2026-12-09):
//   four.meme curve → TokenManager buyTokenAMAP / sellToken · four.meme migrated → PancakeSwap V2
//   Flap (curve or migrated, tax or not) → Flap Portal swapExactInput · anything else → PancakeSwap V2
import { ethers } from "ethers";
import axios from "axios";
import Database from "better-sqlite3";

export const FOUR_HELPER = "0xF251F83e40a78868FcfA3FA4599Dad6494E46034";
export const FLAP_PORTAL = "0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0";
export const ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
export const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const USDT = "0x55d398326f99059fF775485246999027B3197955";

export const erc20 = new ethers.Interface([
    "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)", "function totalSupply() view returns (uint256)", "function decimals() view returns (uint8)",
    "function symbol() view returns (string)", "function name() view returns (string)", "function transfer(address,uint256) returns (bool)",
]);
const tmI = new ethers.Interface(["function buyTokenAMAP(address token, uint256 funds, uint256 minAmount) payable", "function sellToken(address token, uint256 amount)",
    "function sellToken(uint256 origin, address token, uint256 amount, uint256 minFunds)"]);
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11";   // Multicall3: getEthBalance, to read native BNB inside a simulation
const mc3I = new ethers.Interface(["function getEthBalance(address) view returns (uint256)"]);
const portalI = new ethers.Interface(["function swapExactInput((address inputToken,address outputToken,uint256 inputAmount,uint256 minOutputAmount,bytes permitData) params) payable returns (uint256)"]);
const routerI = new ethers.Interface([
    "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])",
    "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
    "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);

/** Some nodes answer eth_getTransactionReceipt with "transaction indexing is in progress" while catching up: treat as "not yet". */
export function makeProvider(url) {
    const p = new ethers.JsonRpcProvider(url, 56, { staticNetwork: true, cacheTimeout: -1 });   // no 250 ms cache: nonces / code must be fresh
    const orig = p.send.bind(p);
    p.send = async (method, params) => {
        try { return await orig(method, params); } catch (e) {
            const m = String(e?.error?.message || e?.message || "");
            if ((method === "eth_getTransactionReceipt" || method === "eth_getTransactionByHash") && /indexing is in progress/i.test(m)) return null;
            throw e;
        }
    };
    return p;
}

let bnbUsd = 0, bnbAt = 0;
export async function bnbPrice(provider) {
    if (Date.now() - bnbAt < 60_000 && bnbUsd) return bnbUsd;
    try {
        const r = routerI.decodeFunctionResult("getAmountsOut", await provider.call({ to: ROUTER, data: routerI.encodeFunctionData("getAmountsOut", [ethers.parseEther("1"), [WBNB, USDT]]) }))[0];
        bnbUsd = Number(ethers.formatEther(r[1])) / 0.9975; bnbAt = Date.now();
    } catch { /* keep the last one */ }
    return bnbUsd;
}
export const usd = (bnbWei, px) => (px ? ` (~$${(Number(ethers.formatEther(bnbWei)) * px).toLocaleString("en-US", { maximumFractionDigits: 2 })})` : "");

let idx;
export function indexRow(token, path) {
    if (idx === undefined) { try { idx = path ? new Database(path, { readonly: true, fileMustExist: true }) : null; } catch { idx = null; } }
    try { return idx?.prepare("SELECT pad, graduated_ts, quote, mc_usd, name, symbol FROM tokens WHERE address = ?").get(token.toLowerCase()) || null; } catch { return null; }
}
/** the token's logo URL from launch metadata (four.meme / Flap), if the index has one */
export function indexLogo(token, path) {
    indexRow("0x0", path);
    try { return idx?.prepare("SELECT logo FROM tokens WHERE address = ?").get(token.toLowerCase())?.logo || null; } catch { return null; }
}
export function indexHoldings(wallet, path) {
    indexRow("0x0", path);
    try {
        return idx?.prepare("SELECT b.token, b.amt, t.symbol, t.name, t.mc_usd, t.supply FROM bal b LEFT JOIN tokens t ON t.address = b.token WHERE b.wallet = ? AND b.amt > 0 ORDER BY t.last_trade_ts DESC LIMIT 20").all(wallet.toLowerCase()) || [];
    } catch { return []; }
}

/** Where a token trades right now. */
export async function routeOf(provider, token, indexPath) {
    const row = indexRow(token, indexPath);
    if (row?.pad === "flap" || (!row && /(7777|8888)$/i.test(token))) return { kind: "flap", spender: FLAP_PORTAL, label: `🦋 Flap${row?.graduated_ts ? " (migrated)" : " (curve)"}`, row };
    try {
        const r = await provider.call({ to: FOUR_HELPER, data: "0x1f69565f" + token.slice(2).toLowerCase().padStart(64, "0") });
        const w = (i) => r.slice(2 + 64 * i, 2 + 64 * (i + 1));
        if (r.length >= 2 + 64 * 12) {
            const manager = ethers.getAddress("0x" + w(1).slice(24));
            const quote = ethers.getAddress("0x" + w(2).slice(24));
            const migrated = BigInt("0x" + w(11)) !== 0n;
            if (manager !== ethers.ZeroAddress) {
                if (!migrated) return { kind: "four", spender: manager, quote, label: "🟡 four.meme (curve)", row };
                return { kind: "v2", spender: ROUTER, path: quote === ethers.ZeroAddress ? [token, WBNB] : [token, quote, WBNB], label: "🥞 PancakeSwap (four.meme migrated)", row };
            }
        }
    } catch { /* not four.meme */ }
    const q = row?.quote && row.quote !== ethers.ZeroAddress ? ethers.getAddress(row.quote) : null;
    return { kind: "v2", spender: ROUTER, path: q ? [token, q, WBNB] : [token, WBNB], label: "🥞 PancakeSwap V2", row };
}

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
/** Calls a vault runs to buy `bnb` worth of `token`. */
export function buyCalls(route, token, vault, bnb, minOut = 0n) {
    if (route.kind === "four") {
        if (route.quote && route.quote !== ethers.ZeroAddress) throw new Error("this four.meme token is paired with a token, not BNB — buy it after it migrates");
        return { calls: [{ target: route.spender, value: bnb, data: tmI.encodeFunctionData("buyTokenAMAP", [token, bnb, minOut]) }], callGas: 900_000n };
    }
    if (route.kind === "flap") {
        return { calls: [{ target: FLAP_PORTAL, value: bnb, data: portalI.encodeFunctionData("swapExactInput", [{ inputToken: ethers.ZeroAddress, outputToken: token, inputAmount: bnb, minOutputAmount: minOut, permitData: "0x" }]) }], callGas: 2_000_000n };
    }
    return { calls: [{ target: ROUTER, value: bnb, data: routerI.encodeFunctionData("swapExactETHForTokensSupportingFeeOnTransferTokens", [minOut, [...route.path].reverse(), vault, deadline()]) }], callGas: 1_000_000n };
}
/** Calls a vault runs to sell `amount` of `token` (approve + sell in one all-or-nothing batch). */
export function sellCalls(route, token, vault, amount, minOut = 0n) {
    const approve = (spender, amt) => ({ target: token, value: 0n, data: erc20.encodeFunctionData("approve", [spender, amt]) });
    if (route.kind === "four") {
        const amt = (amount / 10n ** 9n) * 10n ** 9n;   // four.meme sells whole 1e9 units
        return { amt, calls: [approve(route.spender, amt), { target: route.spender, value: 0n, data: minOut > 0n
            ? tmI.encodeFunctionData("sellToken(uint256,address,uint256,uint256)", [0n, token, amt, minOut])
            : tmI.encodeFunctionData("sellToken(address,uint256)", [token, amt]) }], callGas: 900_000n };
    }
    if (route.kind === "flap") {
        return { amt: amount, callGas: 2_000_000n, calls: [approve(FLAP_PORTAL, amount),
            { target: FLAP_PORTAL, value: 0n, data: portalI.encodeFunctionData("swapExactInput", [{ inputToken: token, outputToken: ethers.ZeroAddress, inputAmount: amount, minOutputAmount: minOut, permitData: "0x" }]) }] };
    }
    return { amt: amount, callGas: 1_000_000n, calls: [approve(ROUTER, amount),
        { target: ROUTER, value: 0n, data: routerI.encodeFunctionData("swapExactTokensForETHSupportingFeeOnTransferTokens", [amount, minOut, route.path, vault, deadline()]) }] };
}

const hx = (v) => "0x" + BigInt(v).toString(16);
/** Run `calls` from `vault` in one eth_simulateV1 block and return how much `read` grew (tokens for a buy, BNB for a sell). */
export async function simulateOut(provider, vault, calls, read, fundBnb = 0n) {
    const one = { from: vault, to: read.to, data: read.data };
    const block = { calls: [one, ...calls.map((c) => ({ from: vault, to: c.target, value: hx(c.value || 0n), data: c.data, gas: hx(3_000_000) })), one] };
    if (fundBnb > 0n) block.stateOverrides = { [vault]: { balance: hx(fundBnb + 10n ** 18n) } };   // quote even before the deposit lands
    const [res] = await provider.send("eth_simulateV1", [{ blockStateCalls: [block], validation: false }, "latest"]);
    const bad = res.calls.find((c) => c.status !== "0x1");
    if (bad) throw new Error("quote reverted: " + String(bad.error?.message || bad.returnData || "").slice(0, 120));
    return BigInt(res.calls.at(-1).returnData) - BigInt(res.calls[0].returnData);
}

/**
 * A trade with a slippage guard: quote it first (eth_simulateV1), then put min-out = quote × (1 − slip) into the
 * launchpad / router call itself, so the swap reverts (and the vault action with it) if the price moved too far.
 * side "buy": amount = BNB in; side "sell": amount = tokens in. Returns { calls, callGas, amt, expected, minOut, slipBps }.
 */
export async function planTrade(provider, route, token, vault, side, amount, slipBps = 1500) {
    const buy = side === "buy";
    const base = buy ? buyCalls(route, token, vault, amount) : sellCalls(route, token, vault, amount);
    const read = buy ? { to: token, data: erc20.encodeFunctionData("balanceOf", [vault]) } : { to: MC3, data: mc3I.encodeFunctionData("getEthBalance", [vault]) };
    const expected = await simulateOut(provider, vault, base.calls, read, buy ? amount : 0n);
    if (expected <= 0n) throw new Error(buy ? "the quote gives 0 tokens for this amount" : "the quote gives 0 BNB for this sell");
    const minOut = (expected * BigInt(10000 - slipBps)) / 10000n;
    const plan = buy ? buyCalls(route, token, vault, amount, minOut) : sellCalls(route, token, vault, base.amt, minOut);
    return { ...plan, amt: plan.amt ?? amount, expected, minOut, slipBps };
}

export async function tokenInfo(provider, token, holder) {
    const c = new ethers.Contract(token, erc20, provider);
    const [name, symbol, decimals, supply, bal] = await Promise.all([c.name().catch(() => "?"), c.symbol().catch(() => "?"), c.decimals().catch(() => 18n),
        c.totalSupply().catch(() => 0n), holder ? c.balanceOf(holder).catch(() => 0n) : 0n]);
    return { name, symbol, decimals: Number(decimals), supply, bal };
}

/** One signed tx: BlockRazor (private bundle) first when configured, else (or on failure) the RPC node. */
export async function submitRaw(raw, provider, blockrazorUrl) {
    let via = "our node";
    if (blockrazorUrl) {
        try {
            const cur = await provider.getBlockNumber();
            const r = await axios.post(blockrazorUrl, { jsonrpc: "2.0", id: 1, method: "eth_sendMevBundle", params: [{ txs: [raw], maxBlockNumber: cur + 20 }] },
                { headers: { "Content-Type": "application/json" }, timeout: 15000 });
            if (!r.data.error) via = "BlockRazor";
        } catch { /* fall through to our node */ }
    }
    if (via === "our node") await provider.send("eth_sendRawTransaction", [raw]);
    return via;
}
