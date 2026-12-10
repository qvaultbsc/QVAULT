// QVault Telegram bot: trading from a quantum-resistant (WOTS) smart-contract wallet on BNB Smart Chain.
// Normally started by web/server.mjs. Standalone: node bot/bot.mjs, with the variables of mainnet/.env.example in bot/.env
import { ethers } from "ethers";
import { readFileSync, existsSync } from "node:fs";
import { openStore } from "./store.mjs";
import { createEngine } from "./engine.mjs";
import { makeProvider, bnbPrice, usd, routeOf, planTrade, tokenInfo, indexHoldings } from "./chain.mjs";
const SLIP_BPS = Number(process.env.QV_SLIPPAGE_BPS || 1500);   // default slippage guard: 15%
import { AFTER_CREATE } from "./docs.mjs";

const HTML = { parse_mode: "HTML", disable_web_page_preview: true };
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const bnbF = (v, d = 4) => Number(ethers.formatEther(v)).toFixed(d);
const tokF = (v, dec = 18) => Number(ethers.formatUnits(v, dec)).toLocaleString("en-US", { maximumFractionDigits: 0 });
const B = (text, data) => ({ text, callback_data: data });
const BUY_PRESETS = ["0.05", "0.1", "0.5", "1"];

/** Wire the bot. `bot` is a node-telegram-bot-api instance (or a test double with the same methods). */
export function startQVaultBot({ bot, engine, provider, indexPath, local = false, faucet = null, allowed = null, docsUrl = null, siteUrl = null, accounts = null }) {
    // accounts (optional): connect codes. resolve(tg) → vault owner id, redeem(code) → owner id | null, link/unlink(tg), webCode(owner) → "QV-…"
    const who = (tgId) => (accounts ? accounts.resolve(tgId) : tgId);
    const DOCS_BTN = docsUrl ? { text: "ℹ️ How it works", url: docsUrl } : null;   // the docs live on the web page only
    const LOCAL = local ? "🧪 <b>LOCAL TEST CHAIN</b> · not real funds\n\n" : "";
    const allow = (uid) => !allowed || allowed.includes(String(uid));
    const waiting = new Map();   // userId → { kind: 'withdraw' | 'buy' | 'import', token? }
    const ask = (chatId, text, kb) => bot.sendMessage(chatId, text, { ...HTML, ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}) });
    const edit = (chatId, mid, text, kb) => bot.editMessageText(text, { chat_id: chatId, message_id: mid, ...HTML, reply_markup: { inline_keyboard: kb || [] } })
        .catch((e) => { if (!/not modified/i.test(e.message)) console.log("[qvault] edit:", e.message); });

    async function home(chatId, userId, mid = null) {
        const u = engine.getUser(userId);
        if (!u) {
            const text = [LOCAL + "⚛️ <b>Quantum Vault (QVAULT)</b>: a quantum-resistant smart-contract wallet on BNB Chain", "",
                "A vault is a smart wallet that only moves on a <b>hash-based (WOTS) signature</b>, the kind a quantum computer cannot forge.", "",
                "1️⃣ <b>Create your vault on the site.</b> Your 24 words are made in your browser and stay with you.",
                "2️⃣ <b>Want to trade here?</b> Tap Import vault and send its 24 words. The bot then keeps them (encrypted) so it can sign trades on four.meme, Flap and PancakeSwap in one tap.", "",
                "<i>/forget deletes your words from the bot at any time.</i>"].join("\n");
            const kb = [[B("📥 Import vault", "qv_imp"), ...(siteUrl ? [{ text: "🌐 Create on the site", url: siteUrl }] : [])], ...(DOCS_BTN ? [[DOCS_BTN]] : [])];
            return mid ? edit(chatId, mid, text, kb) : ask(chatId, text, kb);
        }
        const [st, px] = await Promise.all([engine.status(userId), bnbPrice(provider)]);
        const text = [LOCAL + "⚛️ <b>Quantum Vault (QVAULT)</b>", "", `📍 <code>${st.vault}</code>`, `💰 <b>${bnbF(st.bal)} BNB</b>${usd(st.bal, px)}`,
            `🔑 Keys left: ${st.keysLeft.toLocaleString("en-US")} <i>(set #${st.epoch + 1}, auto-rotates)</i>`, ...(st.backedUp ? [] : ["", "⚠️ <b>Back up your 24 words</b> — 🔑 Backup"]),
            "", "<i>Paste a token address to trade.</i>"].join("\n");
        const kb = [[B("📥 Deposit", "qv_dep"), B("📤 Withdraw", "qv_wd")], [B("📊 Positions", "qv_pos"), B("🔄 Refresh", "qv_home")], [B("🔑 Backup", "qv_bak"), B("🗑 Remove from bot", "qv_fg")], ...(DOCS_BTN ? [[DOCS_BTN]] : []), ...(faucet ? [[B("🚰 +1 test BNB", "qv_fau")]] : [])];
        return mid ? edit(chatId, mid, text, kb) : ask(chatId, text, kb);
    }

    async function tokenCard(chatId, userId, token, mid = null, note = "") {
        const u = engine.getUser(userId);
        const [route, info, vbal, px] = await Promise.all([routeOf(provider, token, indexPath), tokenInfo(provider, token, u.vault), provider.getBalance(u.vault), bnbPrice(provider)]);
        const pct = info.supply > 0n ? Number((info.bal * 1000000n) / info.supply) / 10000 : 0;
        const mc = route.row?.mc_usd;
        const text = [`🪙 <b>${esc(info.name)}</b> ($${esc(info.symbol)}) · ${route.label}`, `<code>${token}</code>`, "",
            ...(mc ? [`💲 Market cap: $${Math.round(mc).toLocaleString("en-US")}`] : []),
            `👜 You hold: <b>${tokF(info.bal, info.decimals)}</b>${info.bal > 0n ? ` (${pct.toFixed(3)}%)` : ""}`,
            `💰 Vault: ${bnbF(vbal)} BNB${usd(vbal, px)}`, ...(note ? ["", note] : [])].join("\n");
        const kb = [BUY_PRESETS.map((v) => B(`🟢 ${v} BNB`, `qv_b_${v}_${token}`)), [B("🟢 Buy X BNB", `qv_bx_${token}`)]];
        if (info.bal > 0n) kb.push([25, 50, 100].map((x) => B(`🔴 Sell ${x}%`, `qv_s_${x}_${token}`)));
        kb.push([B("🔄 Refresh", `qv_t_${token}`), B("📊 Chart", `qv_ch_${token}`), B("🏠 Home", "qv_home")]);
        return mid ? edit(chatId, mid, text, kb) : ask(chatId, text, kb);
    }

    async function trade(chatId, userId, token, side, amountStr, cardMid) {
        const u = engine.getUser(userId);
        const route = await routeOf(provider, token, indexPath);
        const status = await ask(chatId, `⏳ ${side === "buy" ? `Buying with ${amountStr} BNB` : `Selling ${amountStr}%`}… <i>(signing with a one-time quantum-safe key)</i>`);
        const say = (t) => edit(chatId, status.message_id, t);
        try {
            let plan; let info = null;
            if (side === "buy") plan = await planTrade(provider, route, token, u.vault, "buy", ethers.parseEther(amountStr), SLIP_BPS);
            else {
                info = await tokenInfo(provider, token, u.vault);
                const amt = amountStr === "100" ? info.bal : (info.bal * BigInt(amountStr)) / 100n;
                if (amt === 0n) return say("❌ Nothing to sell.");
                plan = await planTrade(provider, route, token, u.vault, "sell", amt, SLIP_BPS);
            }
            const before = await provider.getBalance(u.vault);
            const r = await engine.run(userId, plan.calls, { callGas: plan.callGas, label: `${side}` });
            if (!r.ok) return say(`❌ ${side === "buy" ? "Buy" : "Sell"} failed: <code>${esc(r.reason)}</code>${r.hash ? `\n<a href="https://bscscan.com/tx/${r.hash}">tx</a>` : ""}\n<i>If the price moved more than ${SLIP_BPS / 100}% the swap reverts on purpose. Nothing was spent except gas.</i>`);
            const after = await provider.getBalance(u.vault);
            const guard = side === "buy"
                ? `🛡 min ${Number(ethers.formatUnits(plan.minOut, 18)).toLocaleString("en-US", { maximumFractionDigits: 0 })} tokens (quote −${SLIP_BPS / 100}%)`
                : `🛡 min ${bnbF(plan.minOut, 5)} BNB (quote ${bnbF(plan.expected, 5)} −${SLIP_BPS / 100}%)`;
            await say(`✅ <b>${side === "buy" ? "Bought" : "Sold"}</b> · ${route.label}${side === "sell" ? ` · +${bnbF(after - before, 5)} BNB` : ""}\n${guard}\n<a href="https://bscscan.com/tx/${r.hash}">View tx</a> · via ${r.via}`);
            if (cardMid) tokenCard(chatId, userId, token, cardMid).catch(() => {});
        } catch (e) {
            await say(`❌ ${esc(String(e.shortMessage || e.message).slice(0, 300))}`);
        }
    }

    bot.onText(/^\/start(?:@\w+)?(?:\s+(\S+))?/, (msg, m) => {
        if (msg.chat.type !== "private") return;
        if (!allow(msg.from.id)) return ask(msg.chat.id, "⚛️ QVault is in private testing — coming soon.");
        return home(msg.chat.id, who(msg.from.id)).catch((e) => ask(msg.chat.id, `❌ ${esc(e.message)}`));
    });
    bot.onText(/^\/forget(?:@\w+)?$/, (msg) => {
        if (msg.chat.type !== "private" || !allow(msg.from.id)) return;
        const uid = who(msg.from.id);
        if (!engine.getUser(uid)) return ask(msg.chat.id, "The bot has no vault words for you.");
        return ask(msg.chat.id, "🗑 <b>Delete your 24 words from the bot?</b>\n\nThe vault and its funds stay on BNB Chain.", [[B("🗑 Yes, delete my words", "qv_fgy"), B("Cancel", "qv_home")]]);
    });
    bot.onText(/^\/help(?:@\w+)?/, (msg) => allow(msg.from.id) && ask(msg.chat.id, "ℹ️ How QVault works — one-time keys, trading, fees and backup — is on the web page.", DOCS_BTN ? [[DOCS_BTN]] : null));

    bot.on("message", async (msg) => {
        const t = (msg.text || "").trim();
        if (!t || t.startsWith("/") || msg.chat.type !== "private" || !allow(msg.from.id)) return;
        const userId = who(msg.from.id); const chatId = msg.chat.id;
        const w = waiting.get(userId);
        try {
            if (w?.kind === "import") {
                waiting.delete(userId);
                bot.deleteMessage(chatId, msg.message_id).catch(() => {});
                const st = await ask(chatId, "⏳ Restoring your vault (rebuilding 1,024 keys)…");
                const r = await engine.importVault(userId, t.toLowerCase().replace(/\s+/g, " "));
                engine.markBackedUp?.(userId);
                await edit(chatId, st.message_id, `✅ Vault restored: <code>${r.vault}</code>`);
                return home(chatId, userId);
            }
            if (w?.kind === "buy") {
                waiting.delete(userId);
                const n = Number(t.replace(",", "."));
                if (!(n > 0 && n <= 100)) return ask(chatId, "❌ Send an amount in BNB, e.g. <code>0.2</code>");
                return trade(chatId, userId, w.token, "buy", String(n), w.cardMid);
            }
            if (w?.kind === "withdraw") {
                const m = t.match(/(0x[0-9a-fA-F]{40})\s+(all|\d+(?:[.,]\d+)?)/i);
                if (!m) return ask(chatId, "❌ Send <code>address amount</code>, e.g. <code>0xabc… 0.5</code> or <code>0xabc… all</code>");
                waiting.delete(userId);
                const to = ethers.getAddress(m[1].toLowerCase());
                const u = engine.getUser(userId);
                let value = m[2].toLowerCase() === "all" ? null : ethers.parseEther(m[2].replace(",", "."));
                if (value === null) value = (await provider.getBalance(u.vault)) - 800_000n * ethers.parseUnits("0.1", "gwei") * 2n;   // keep the relayer fee
                if (value <= 0n) return ask(chatId, "❌ The vault has too little BNB.");
                const st = await ask(chatId, `⏳ Sending ${bnbF(value)} BNB to <code>${short(to)}</code>…`);
                const r = await engine.run(userId, [{ target: to, value, data: "0x" }], { callGas: 100_000n, label: "withdraw" });
                return edit(chatId, st.message_id, r.ok ? `✅ Sent ${bnbF(value)} BNB to <code>${to}</code>\n<a href="https://bscscan.com/tx/${r.hash}">View tx</a>` : `❌ Withdraw failed: <code>${esc(r.reason)}</code>`);
            }
            const ca = t.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/);
            if (ca && engine.getUser(userId)) return tokenCard(chatId, userId, ethers.getAddress(ca[0].toLowerCase()));
        } catch (e) {
            ask(chatId, `❌ ${esc(String(e.shortMessage || e.message).slice(0, 300))}`);
        }
    });

    bot.on("callback_query", async (q) => {
        const d = q.data || "";
        if (!d.startsWith("qv_")) return;
        const userId = who(q.from.id); const chatId = q.message.chat.id; const mid = q.message.message_id;
        if (!allow(userId)) return bot.answerCallbackQuery(q.id, { text: "Private testing" }).catch(() => {});
        bot.answerCallbackQuery(q.id).catch(() => {});
        try {
            if (d === "qv_home") return home(chatId, userId, mid);
            if (d === "qv_new") return ask(chatId, "🌐 New vaults are created on the site, so your 24 words are made on your own device. Then import them here to trade.", siteUrl ? [[{ text: "🌐 Create on the site", url: siteUrl }]] : null);
            if (d === "qv_imp") {
                waiting.set(userId, { kind: "import" });
                return ask(chatId, ["📥 <b>Import a vault for trading</b>", "", "Send its 24 words. Your message is deleted right away.", "",
                    "⚠️ The bot then <b>keeps your words, encrypted</b>, so it can sign trades for you. Use a separate, smaller vault for trading if you can. /forget deletes them."].join("\n"));
            }
            if (d === "qv_fg") return ask(chatId, "🗑 <b>Remove this vault from the bot?</b>\n\nThe bot deletes your 24 words and key data and can no longer trade for you. The vault and its funds stay on BNB Chain; open it on the site with your words.", [[B("🗑 Yes, delete my words", "qv_fgy"), B("Cancel", "qv_home")]]);
            if (d === "qv_fgy") {
                const vault = engine.forget(userId);
                return edit(chatId, mid, vault ? `✅ Deleted. The bot no longer has the words for <code>${vault}</code>. Your funds are untouched.` : "Nothing to delete.");
            }
            if (d === "qv_saved") { engine.markBackedUp?.(userId); return bot.deleteMessage(chatId, mid).catch(() => {}); }
            if (!engine.getUser(userId)) return home(chatId, userId);
            if (d === "qv_fau" && faucet) { await faucet(engine.getUser(userId).vault); return home(chatId, userId, mid); }
            if (d === "qv_dep") return ask(chatId, `📥 <b>Deposit</b> — send BNB or any BSC token to your vault:\n\n<code>${engine.getUser(userId).vault}</code>\n\n<i>Keep ~0.002 BNB in it for the relayer fee of each trade.</i>`);
            if (d === "qv_wd") { waiting.set(userId, { kind: "withdraw" }); return ask(chatId, "📤 <b>Withdraw BNB</b> — send <code>address amount</code> (or <code>address all</code>)."); }
            if (d === "qv_bak") return ask(chatId, `🔑 <b>Backup words</b>\n\n<tg-spoiler>${esc(engine.backupWords(userId))}</tg-spoiler>`, [[B("✅ Saved — delete this", "qv_saved")]]);
            if (d === "qv_pos") {
                const u = engine.getUser(userId);
                const rows = indexHoldings(u.vault, indexPath);
                if (!rows.length) return ask(chatId, "📊 No token positions found yet. <i>(four.meme / Flap tokens are tracked; paste any CA to check it.)</i>");
                return ask(chatId, "📊 <b>Positions</b>", rows.slice(0, 15).map((r) => [B(`${r.symbol || short(r.token)} · ${Math.round(r.amt).toLocaleString("en-US")}`.slice(0, 60), `qv_t_${r.token}`)]));
            }
            const [, act, a, b] = d.split("_");
            if (act === "t") return tokenCard(chatId, userId, ethers.getAddress(a), mid);
            if (act === "ch") return ask(chatId, `📊 <a href="https://gmgn.ai/bsc/token/${a}">GMGN</a> · <a href="https://dexscreener.com/bsc/${a}">DexScreener</a> · <a href="https://bscscan.com/token/${a}">BscScan</a>`);
            if (act === "b") return trade(chatId, userId, ethers.getAddress(b), "buy", a, mid);
            if (act === "s") return trade(chatId, userId, ethers.getAddress(b), "sell", a, mid);
            if (act === "bx") { waiting.set(userId, { kind: "buy", token: ethers.getAddress(a), cardMid: mid }); return ask(chatId, "🟢 How much BNB? e.g. <code>0.2</code>"); }
        } catch (e) {
            ask(chatId, `❌ ${esc(String(e.shortMessage || e.message).slice(0, 300))}`);
        }
    });
}

/* ── run as a process ── */
if (import.meta.url === `file://${process.argv[1]}`) {
    const envFile = new URL("./.env", import.meta.url);
    if (existsSync(envFile)) for (const line of readFileSync(envFile, "utf8").split("\n")) { const m = line.match(/^\s*([A-Z_0-9]+)\s*=\s*(.*)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; }
    const need = ["QV_BOT_TOKEN", "QV_MASTER_KEY", "QV_RELAYER_KEY", "QV_FACTORY"];
    const missing = need.filter((k) => !process.env[k]);
    if (missing.length) { console.error("missing env:", missing.join(", ")); process.exit(1); }
    const { default: TelegramBot } = await import("node-telegram-bot-api");
    const provider = makeProvider(process.env.BSC_RPC || "https://bsc-dataseed.bnbchain.org");
    const store = openStore(process.env.QV_DB || new URL("./data/qvault.db", import.meta.url).pathname, process.env.QV_MASTER_KEY);
    const engine = createEngine({ provider, relayerKey: process.env.QV_RELAYER_KEY, factory: process.env.QV_FACTORY, store,
        gasGwei: process.env.QV_GAS_GWEI || "0.1", blockrazor: process.env.BLOCKRAZOR_AUTH || null });
    engine.markBackedUp = (uid) => store.markBackedUp(uid);
    const bot = new TelegramBot(process.env.QV_BOT_TOKEN, { polling: { interval: 1000, params: { timeout: 10, allowed_updates: ["message", "callback_query"] } }, request: { agentOptions: { keepAlive: true, family: 4 }, timeout: 30000 } });
    startQVaultBot({ bot, engine, provider, indexPath: process.env.QV_INDEX_DB || "" });
    const me = await bot.getMe();
    console.log(`QVault bot @${me.username} · relayer ${engine.relayer} · factory ${process.env.QV_FACTORY}`);
}
