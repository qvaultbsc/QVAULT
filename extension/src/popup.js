// Quantum Vault popup. It never handles the seed itself after setup: signing happens in the background worker.
const API = "https://qvault.finance";
const $ = (s, r = document) => r.querySelector(s);
const app = $("#app");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a).trim());
const nf = (x, d = 4) => Number(x).toLocaleString("en-US", { maximumFractionDigits: d });
const usd = (v) => (!isFinite(v) ? "" : v > 0 && v < 0.01 ? "<$0.01" : "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const fromWei = (v, dec, d = 6) => { const s = BigInt(v).toString().padStart(dec + 1, "0"); const i = s.slice(0, -dec) || "0"; const f = s.slice(-dec).replace(/0+$/, "").slice(0, d); return f ? `${i}.${f}` : i; };
const toWei = (str, dec) => { const m = String(str).trim().replace(",", ".").match(/^(\d*)(?:\.(\d*))?$/); if (!m || (!m[1] && !m[2])) throw new Error("Enter an amount, like 0.25"); return BigInt(m[1] || "0") * 10n ** BigInt(dec) + BigInt((m[2] || "").slice(0, dec).padEnd(dec, "0") || "0"); };
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleDateString(); };
const scan = (h) => (/^0x[0-9a-fA-F]{64}$/.test(h || "") && STATE?.chain?.explorer ? `${STATE.chain.explorer}/tx/${h}` : null);

async function bg(type, data) {
    const r = await chrome.runtime.sendMessage({ type, data });
    if (!r?.ok) throw new Error(r?.error || "Something went wrong");
    return r.result;
}
function toast(t, ms = 3500) { const el = $("#toast"); el.textContent = t; el.classList.add("on"); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove("on"), ms); }
async function copy(text, label) { try { await navigator.clipboard.writeText(text); toast(`${label} copied`); } catch { toast("Couldn't copy"); } }
const view = (html) => { app.innerHTML = html; app.scrollTop = 0; };
const busy = (btn, label) => { btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = label; };
const unbusy = (btn) => { btn.disabled = false; btn.textContent = btn.dataset.label || btn.textContent; };
/* network logos ship with the extension (icons/chains): the extension's CSP allows images from itself only */
const netIcon = (c, cls = "tok") => `<img class="${cls} chainlogo" src="icons/chains/${esc(c?.key || "bsc")}.png" alt="${esc(c?.name || "BNB Chain")}">`;
/* a network's gas coin: its own logo, with the network as a small badge where the coin comes from elsewhere (ETH on Base) */
const GAS_LOGO = { base: "eth", arb: "eth", op: "eth", rh: "eth", elysium: "hype" };
const coinIcon = (c) => {
    const g = GAS_LOGO[c?.key];
    if (!g) return netIcon(c);
    return `<span class="coin"><img class="tok chainlogo" src="icons/chains/${g}.png" alt="${esc(c.symbol)}"><img class="badge" src="icons/chains/${esc(c.key)}.png" alt="${esc(c.name)}"></span>`;
};
const SYM = () => STATE?.chain?.symbol || "BNB";
const tokIcon = (ca, sym) => `<img class="tok" src="${API}/api/logo/${esc(ca)}" alt="" data-initial="${esc((sym || "?").replace(/^\$/, "").slice(0, 1).toUpperCase())}">`;
document.addEventListener("error", (e) => { const img = e.target; if (img?.tagName === "IMG" && img.classList.contains("tok")) { const d = document.createElement("span"); d.className = "tok ph"; d.textContent = img.dataset.initial || "?"; img.replaceWith(d); } }, true);
const titlebar = (title, back) => `<div class="titlebar"><button class="icon-btn" data-back="${back}" aria-label="Back"><svg><use href="#i-back"/></svg></button><h2>${esc(title)}</h2></div>`;
app.addEventListener("click", (e) => { const b = e.target.closest("[data-back]"); if (b) screens[b.dataset.back](); });

let STATE = null, OV = null, FEES = null;
const adding = () => !!STATE?.hasVault;   // a vault is already here: Create / Restore add one more
const firstBack = () => (adding() ? "accounts" : "welcome");
/** a small colored disc per vault address (like an account avatar) */
const AV_COLORS = ["#01888C", "#FC7500", "#034F5D", "#F73F01", "#FC1960", "#C7144C", "#F3C100", "#1598F2", "#2465E1", "#F19E02"];
const avatar = (addr, cls = "av") => {
    let h = 2166136261;   // FNV-1a over the address, then a small PRNG
    for (const ch of String(addr).toLowerCase()) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
    const rnd = () => { h = (h + 0x6D2B79F5) >>> 0; let t = Math.imul(h ^ (h >>> 15), h | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pal = AV_COLORS.slice(), pick = () => pal.splice(Math.floor(rnd() * pal.length), 1)[0];
    let out = `<rect width="100" height="100" fill="${pick()}"/>`;
    for (let i = 0; i < 3; i++) {
        const a = rnd() * Math.PI * 2, r = 25 + rnd() * 30, x = (Math.cos(a) * r).toFixed(1), y = (Math.sin(a) * r).toFixed(1);
        out += `<rect width="100" height="100" fill="${pick()}" transform="translate(${x} ${y}) rotate(${(rnd() * 360).toFixed(1)} 50 50)"/>`;
    }
    return `<svg class="${cls}" viewBox="0 0 100 100" role="img" aria-hidden="true">${out}</svg>`;
};

/* ── screens ── */
const screens = {
    async start() {
        const approveId = location.hash.match(/approve=([\w-]+)/)?.[1];
        STATE = await bg("state");
        if (approveId) { document.body.classList.add("window"); return screens.approve(approveId); }
        if (!STATE.hasVault) return screens.welcome();
        if (STATE.locked) return screens.unlock();
        return screens.home();
    },

    welcome() {
        view(`<div class="pad grow stack" data-u="c16">
            <svg class="logo spin"><use href="#atom"/></svg>
            <div class="center stack" data-u="g6"><h1>Quantum Vault</h1><div class="muted">A quantum-resistant smart-contract wallet for BNB Chain, Ethereum, Base, Arbitrum and more. Your 24 words stay on this device.</div></div>
          </div>
          <div class="foot stack"><button class="primary" id="new">Create a new vault</button><button id="imp">I already have 24 words</button></div>`);
        $("#new").onclick = () => screens.password("create");
        $("#imp").onclick = () => screens.importWords();
    },

    password(next) {
        view(`${titlebar("Create a password", "welcome")}
          <div class="pad stack grow">
            <div class="muted">It unlocks Quantum Vault on this device. It can't restore your vault: only your 24 words can.</div>
            <input type="password" id="p1" placeholder="Password (8+ characters)" autocomplete="new-password">
            <input type="password" id="p2" placeholder="Confirm password" autocomplete="new-password">
          </div>
          <div class="foot"><button class="primary" id="go" data-u="full">Continue</button></div>`);
        $("#p1").focus();
        $("#go").onclick = async () => {
            const a = $("#p1").value, b = $("#p2").value;
            if (a.length < 8) return toast("Use at least 8 characters.");
            if (a !== b) return toast("The passwords don't match.");
            if (next === "create") { const { words } = await bg("create"); screens.words(words, a); }
        };
    },

    words(words, password) {
        const ws = words.split(" ");
        view(`${titlebar("Your 24 words", firstBack())}
          <div class="pad stack grow">
            <div class="note warn">Write these words on paper, in order. They are the only way to restore this vault. We never see them and can't recover them. They work only in Quantum Vault: don't import them into MetaMask.</div>
            <ol class="words">${ws.map((w) => `<li>${esc(w)}</li>`).join("")}</ol>
            <button class="ghost" id="cp"><svg width="15" height="15" class="ico"><use href="#i-copy"/></svg> Copy words</button>
          </div>
          <div class="foot"><button class="primary" id="go" data-u="full">I saved them</button></div>`);
        $("#cp").onclick = () => copy(words, "Words");
        $("#go").onclick = () => screens.check(ws, password);
    },

    check(ws, password) {
        const pick = []; while (pick.length < 3) { const i = Math.floor(Math.random() * 24); if (!pick.includes(i)) pick.push(i); }
        pick.sort((a, b) => a - b);
        view(`${titlebar("Check your words", firstBack())}
          <div class="pad stack grow">
            <div class="muted">Type words ${pick.map((i) => `#${i + 1}`).join(", ")} from your paper.</div>
            ${pick.map((i, k) => `<input id="c${k}" placeholder="Word #${i + 1}" autocomplete="off" autocapitalize="none" spellcheck="false">`).join("")}
          </div>
          <div class="foot stack"><button class="primary" id="go">Create vault</button><button class="ghost" id="again">Show the words again</button></div>`);
        $("#c0").focus();
        $("#again").onclick = () => screens.words(ws.join(" "), password);
        $("#go").onclick = async () => {
            if (pick.some((i, k) => $(`#c${k}`).value.trim().toLowerCase() !== ws[i])) return toast("Those words don't match your paper.");
            screens.working("Creating your vault", "Building your quantum-resistant keys on this device. This takes a few seconds.");
            try { await bg("createConfirm", { password }); STATE = await bg("state"); toast(`${STATE.name} created`); screens.home(); }
            catch (e) { toast(e.message, 6000); screens.check(ws, password); }
        };
    },

    importWords() {
        const add = adding() && !STATE.locked;
        view(`${titlebar(add ? "Import a vault" : "Restore a vault", firstBack())}
          <div class="pad stack grow">
            <textarea id="w" rows="4" placeholder="Your 24 words, separated by spaces" autocomplete="off" autocapitalize="none" spellcheck="false"></textarea>
            ${add ? `<div class="muted">It joins your other vaults and uses the same password.</div>` : `<input type="password" id="p1" placeholder="New password (8+ characters)" autocomplete="new-password">
            <input type="password" id="p2" placeholder="Confirm password" autocomplete="new-password">
            <div class="muted">The words are encrypted with this password and stay on this device.</div>
            ${STATE?.locked && STATE?.vaults?.length > 1 ? `<div class="note warn">This resets Quantum Vault on this device: your other ${STATE.vaults.length - 1} vault(s) are removed from it (their funds stay where they are). Add them again later with their 24 words.</div>` : ""}`}
          </div>
          <div class="foot"><button class="primary" id="go" data-u="full">${add ? "Import" : "Restore"}</button></div>`);
        $("#w").focus();
        $("#go").onclick = async () => {
            const words = $("#w").value;
            if (words.trim().split(/\s+/).length !== 24) return toast("Enter all 24 words.");
            let a = null;
            if (!add) {
                a = $("#p1").value; const b = $("#p2").value;
                if (a.length < 8) return toast("Use at least 8 characters.");
                if (a !== b) return toast("The passwords don't match.");
            }
            screens.working(add ? "Importing your vault" : "Restoring your vault", "Rebuilding your keys on this device. This takes a few seconds.");
            try {
                const r = await bg("import", { words, password: a, reset: !add && !!STATE?.hasVault }); STATE = await bg("state");
                toast(r.classic ? `${STATE.name} ${add ? "imported" : "restored"}, with its classic BNB Chain vault` : `${STATE.name} ${add ? "imported" : "restored"}`, r.classic ? 6000 : 3500); screens.home();
            }
            catch (e) { toast(e.message, 6000); screens.importWords(); }
        };
    },

    working(title, text) {
        view(`<div class="pad grow stack" data-u="c14"><svg class="logo spin"><use href="#atom"/></svg>
          <div class="center stack" data-u="g6"><h2>${esc(title)}</h2><div class="muted">${esc(text)}</div></div></div>`);
    },

    unlock(after) {
        view(`<div class="pad grow stack" data-u="c16">
            <svg class="logo"><use href="#atom"/></svg>
            <div class="center stack" data-u="g6"><h1>Welcome back</h1><div class="muted">Unlock Quantum Vault</div></div>
            <input type="password" id="p" placeholder="Password" autocomplete="current-password">
            <button class="primary" id="go">Unlock</button>
          </div>
          <div class="foot center"><button class="ghost" id="forgot">Forgot your password? Restore with your 24 words</button></div>`);
        $("#p").focus();
        const go = async () => { const btn = $("#go"); busy(btn, "Unlocking…"); try { await bg("unlock", { password: $("#p").value }); (after || screens.home)(); } catch (e) { toast(e.message); unbusy(btn); } };
        $("#go").onclick = go;
        $("#p").addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
        $("#forgot").onclick = () => screens.importWords();
    },

    async home(tab = "tokens") {
        // refresh: right after Create or Restore, STATE still holds the empty pre-vault state
        STATE = await bg("state");
        view(`<div class="top"><svg class="mark"><use href="#atom"/></svg>
            <button class="acct" id="acct" title="Switch vault">${avatar(STATE.vault, "av sm")}<span class="an">${esc(STATE.name)}</span><span class="caret">▾</span></button>
            <button class="net" id="net" title="Switch network">${netIcon(STATE.chain, "")}<span>${esc(STATE.chain.name)}</span><span class="caret">▾</span></button>
            <button class="icon-btn" id="settings" aria-label="Settings"><svg><use href="#i-gear"/></svg></button></div>
          <div class="hero"><button class="addr" id="addr" title="Copy vault address">${esc(short(STATE.vault))} <svg width="12" height="12"><use href="#i-copy"/></svg></button><div class="total" id="total">…</div><div class="sub" id="sub"></div></div>
          <div class="actions">
            <button class="act" id="send"><span class="circle"><svg><use href="#i-send"/></svg></span>Send</button>
            <button class="act" id="recv"><span class="circle"><svg><use href="#i-recv"/></svg></span>Receive</button>
            <button class="act" id="scan"><span class="circle"><svg><use href="#i-scan"/></svg></span>Explorer</button>
          </div>
          <div class="keys" id="keys"><svg><use href="#i-shield"/></svg><span>Reading your one-time keys…</span></div>
          <div class="tabs"><button class="tab ${tab === "tokens" ? "on" : ""}" data-tab="tokens">Tokens</button><button class="tab ${tab === "activity" ? "on" : ""}" data-tab="activity">Activity</button></div>
          <div class="list grow" id="list"><div class="empty">Loading…</div></div>`);
        $("#acct").onclick = () => screens.accounts();
        $("#net").onclick = () => screens.networks();
        $("#addr").onclick = () => copy(STATE.vault, "Vault address");
        $("#settings").onclick = () => screens.settings();
        $("#send").onclick = () => screens.send();
        $("#recv").onclick = () => screens.receive();
        $("#scan").onclick = () => (STATE.chain.explorer ? chrome.tabs.create({ url: `${STATE.chain.explorer}/address/${STATE.vault}` }) : toast(`${STATE.chain.name} has no explorer link yet.`));
        app.querySelectorAll("[data-tab]").forEach((b) => (b.onclick = () => screens.home(b.dataset.tab)));
        try { OV = await bg("overview"); } catch (e) { $("#list").innerHTML = `<div class="empty">${esc(e.message)}</div>`; $("#total").textContent = "—"; return; }
        const C = OV.chain, sym = C.symbol;
        if (OV.unsupported) {
            $("#total").textContent = "—"; $("#sub").textContent = "";
            $("#send").disabled = true;
            $("#keys").innerHTML = `<svg><use href="#i-shield"/></svg><span>${esc(STATE.name)} is a classic vault</span>`;
            $("#list").innerHTML = `<div class="note warn" data-u="mx">Classic vaults work on BNB Chain only. Switch back to BNB Chain, or add a multichain vault (+ Add vault) to use ${esc(C.name)}. A new vault has one address on every network.</div>`;
            return;
        }
        const px = OV.usdPrice || 0;
        const toks = (OV.positions || []).map((r) => ({ ...r, usd: r.mc_usd && r.supply ? (r.amt * r.mc_usd) / r.supply : null }));
        const total = Number(OV.bal) * px + toks.reduce((a, t) => a + (t.usd || 0), 0);
        $("#total").textContent = px ? usd(total) : `${nf(OV.bal)} ${sym}`;
        $("#sub").innerHTML = `<img class="chainlogo" src="icons/chains/${esc(GAS_LOGO[C.key] || C.key)}.png" alt=""> ${esc(nf(OV.bal, 6))} ${esc(sym)}`;
        $("#keys").innerHTML = OV.multi && !OV.exists
            ? `<svg><use href="#i-shield"/></svg><span>Ready on ${esc(C.name)}: your first send here activates the vault</span>`
            : `<svg><use href="#i-shield"/></svg><span><b>${nf(OV.keysLeft, 0)}</b> quantum-safe keys left${OV.keysLeft <= 8 ? ", switching to a fresh set" : ""}</span>`;
        if (OV.direct) $("#keys").insertAdjacentHTML("afterend", `<div class="note warn" data-u="mx">qvault.finance is unreachable. Balances come straight from ${esc(C.name)}, and sends go out from your gas wallet (Settings).</div>`);
        if (tab === "tokens") {
            $("#list").innerHTML = `<div class="item">${coinIcon(C)}<div class="meta"><div class="name">${esc(sym)}</div><div class="small">${esc(C.name)}</div></div>
                <div class="right">${esc(nf(OV.bal, 6))}<div class="small">${px ? usd(Number(OV.bal) * px) : ""}</div></div></div>`
              + toks.map((t) => `<button class="item" data-send="${esc(t.token)}">${tokIcon(t.token, t.symbol)}<div class="meta"><div class="name">${esc(t.symbol || short(t.token))}</div><div class="small">${esc(t.name || "")}</div></div>
                <div class="right">${esc(nf(t.amt, 2))}<div class="small">${t.usd != null ? usd(t.usd) : ""}</div></div></button>`).join("")
              + (toks.length ? "" : `<div class="empty">Tokens you receive on ${esc(C.name)} show up here.</div>`)
              + `<button class="ghost" id="addtok" data-u="mx">+ Add a token</button>`;
            app.querySelectorAll("[data-send]").forEach((b) => (b.onclick = () => screens.send(b.dataset.send)));
            $("#addtok").onclick = () => screens.addToken();
        } else {
            const acts = await bg("activity");
            $("#list").innerHTML = acts.length ? acts.map((a) => `<div class="item"><span class="st ${a.ok ? "ok" : "bad"}">${a.ok ? "✓" : "✕"}</span>
                <div class="meta"><div class="name" data-u="w5">${esc(a.label)}</div><div class="small">${ago(a.t)}${a.key ? ` · key #${a.key}` : ""}</div></div>
                ${scan(a.hash) ? `<a href="${scan(a.hash)}" target="_blank" rel="noopener" class="small">Explorer</a>` : ""}</div>`).join("")
              : `<div class="empty">Your sends on ${esc(C.name)} appear here, each with an explorer link.</div>`;
        }
    },

    /* ── network switcher (MetaMask style): one address on every network for multichain vaults ── */
    async networks() {
        STATE = await bg("state");
        const classic = STATE.kind !== "multi";
        view(`${titlebar("Networks", "home")}
          ${classic ? `<div class="note warn" data-u="mx">${esc(STATE.name)} is a classic vault: BNB Chain only. Multichain vaults have one address on all of these networks.</div>` : ""}
          ${classic ? "" : `<button class="item actlink" id="actgo"><span class="tok netdot ok">⚡</span><div class="meta"><div class="name">Activate networks</div><div class="small">Set up your vault ahead of the first send</div></div><div class="right">›</div></button>`}
          <div class="list grow">${STATE.chains.map((c) => `<button class="item${c.id === STATE.chain.id ? " on" : ""}" data-net="${c.id}">${netIcon(c)}
              <div class="meta"><div class="name">${esc(c.name)}${c.id === STATE.chain.id ? " ✓" : ""}</div><div class="small" data-nst="${c.id}">${esc(c.symbol)}</div></div>
              <div class="right" data-nbal="${c.id}"></div></button>`).join("")}</div>`);
        if (!classic) {
            $("#actgo").onclick = () => screens.activation();
            bg("netStatus").then((m) => {
                for (const c of STATE.chains) {
                    const x = m?.[c.id], st = app.querySelector(`[data-nst="${c.id}"]`), b = app.querySelector(`[data-nbal="${c.id}"]`);
                    if (!x || !st) continue;
                    st.innerHTML = x.exists ? `<span class="nst ok">● Active</span>` : `<span class="nst">○ Ready</span>`;
                    if (BigInt(x.balWei || 0) > 0n) b.innerHTML = `${esc(nf(fromWei(x.balWei, 18, 6), 4))}<div class="small">${esc(c.symbol)}</div>`;
                }
            }).catch(() => {});
        }
        app.querySelectorAll("[data-net]").forEach((b) => (b.onclick = async () => {
            try { await bg("setChain", { chainId: Number(b.dataset.net) }); STATE = await bg("state"); toast(`Switched to ${STATE.chain.name}`); screens.home(); } catch (e) { toast(e.message); }
        }));
    },
    /* activate the vault on networks ahead of the first send: the vault pays the one-time fee from its balance there */
    async activation() {
        view(`${titlebar("Activate networks", "networks")}
          <div class="pad stack"><div class="muted">Your address already receives on every network. A network sets up your vault with your first send there. You can also do it now where the vault holds funds: it pays the one-time fee itself.</div></div>
          <div class="list grow" id="al"><div class="empty">Checking every network…</div></div>
          <div class="foot"><button class="primary" id="all" data-u="full" disabled>Activate all</button></div>`);
        let m;
        try { m = await bg("netStatus"); } catch (e) { $("#al").innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
        const rows = STATE.chains.map((c) => ({ c, x: m?.[c.id] }));
        const can = rows.filter((r) => r.x && !r.x.exists && BigInt(r.x.balWei || 0) > 0n);
        $("#al").innerHTML = rows.map(({ c, x }) => `<div class="item">${netIcon(c)}<div class="meta"><div class="name">${esc(c.name)}</div>
              <div class="small" data-q="${c.id}">${!x ? "Not reachable right now" : x.exists ? `<span class="nst ok">● Active</span>` : BigInt(x.balWei || 0) > 0n ? "Reading the fee…" : `No ${esc(c.symbol)} here yet: activates with your first send`}</div></div>
              <div class="right">${x && !x.exists && BigInt(x.balWei || 0) > 0n ? `<button class="ghost" data-act="${c.id}" disabled>Activate</button>` : ""}</div></div>`).join("");
        const one = async (id) => {
            const c = STATE.chains.find((y) => y.id === id);
            screens.progress(`Activating on ${c.name}`);
            try {
                const r = await bg("activate", { chainId: id });
                const link = r.hash && c.explorer ? `${c.explorer}/tx/${r.activationHash || r.hash}` : null;
                view(`<div class="pad grow"><div class="done"><div class="ring ${r.ok ? "ok" : "bad"}">${r.ok ? "✓" : "✕"}</div><h2>${esc(r.ok ? `Active on ${c.name}` : `Not activated: ${r.reason || "try again"}`)}</h2>
                    ${link ? `<a href="${esc(link)}" target="_blank" rel="noopener">View on the explorer</a>` : ""}</div></div>
                  <div class="foot"><button class="primary" id="done" data-u="full">Done</button></div>`);
                $("#done").onclick = () => screens.activation();
            } catch (e) { toast(e.message); screens.activation(); }
        };
        app.querySelectorAll("[data-act]").forEach((b) => (b.onclick = () => one(Number(b.dataset.act))));
        for (const { c } of can) {
            bg("activationQuote", { chainId: c.id }).then((q) => {
                const el = app.querySelector(`[data-q="${c.id}"]`), b = app.querySelector(`[data-act="${c.id}"]`);
                if (!el) return;
                if (q.active) { el.innerHTML = `<span class="nst ok">● Active</span>`; b?.remove(); return; }
                el.textContent = `Fee ${fromWei(q.fee, 18, 6)} ${c.symbol}${q.enough ? "" : `: needs more ${c.symbol}`}`;
                if (b) b.disabled = !q.enough;
            }).catch(() => { const el = app.querySelector(`[data-q="${c.id}"]`); if (el) el.textContent = "Fee not available right now"; });
        }
        const all = $("#all");
        all.textContent = can.length ? `Activate all (${can.length})` : "Nothing to activate now";
        all.disabled = !can.length;
        all.onclick = async () => {
            view(`<div class="pad grow stack" data-u="c10"><svg class="logo spin"><use href="#atom"/></svg><h2 class="center">Activating your vault</h2><div class="muted center" id="jp">Starting…</div></div>`);
            const tick = setInterval(async () => {
                const j = await bg("actJob").catch(() => null); const el = $("#jp");
                if (j && el) el.textContent = `${j.done.length + j.failed.length} of ${j.todo.length} networks done`;
            }, 1500);
            let j; try { j = await bg("activateAll"); } catch (e) { clearInterval(tick); toast(e.message); return screens.activation(); }
            clearInterval(tick);
            const name = (id) => STATE.chains.find((y) => y.id === id)?.name || id;
            view(`<div class="pad grow"><div class="done"><div class="ring ${j.failed.length ? "bad" : "ok"}">${j.failed.length ? "!" : "✓"}</div>
                <h2>${j.done.length ? `Active on ${j.done.map((d) => esc(name(d.chainId))).join(", ")}` : "No network was activated"}</h2>
                ${j.failed.map((f) => `<div class="muted">${esc(name(f.chainId))}: ${esc(f.reason || "not activated")}</div>`).join("")}</div></div>
              <div class="foot"><button class="primary" id="done" data-u="full">Done</button></div>`);
            $("#done").onclick = () => screens.networks();
        };
    },
    addToken() {
        view(`${titlebar("Add a token", "home")}
          <div class="pad stack grow">
            <div class="muted">Paste the token's contract address on <b>${esc(STATE.chain.name)}</b>. It's listed for this vault on this network.</div>
            <input id="ca" placeholder="Token address (0x…)" autocomplete="off" spellcheck="false">
          </div>
          <div class="foot"><button class="primary" id="go" data-u="full">Add token</button></div>`);
        $("#ca").focus();
        $("#go").onclick = async () => {
            const ca = $("#ca").value.trim(); if (!isAddr(ca)) return toast("Enter a token address (0x…)");
            const btn = $("#go"); busy(btn, "Checking…");
            try { await bg("addToken", { ca }); toast("Token added"); screens.home(); } catch (e) { toast(e.message, 5000); unbusy(btn); }
        };
    },

    /* ── vault switcher: every vault on this device, MetaMask style ── */
    async accounts() {
        STATE = await bg("state");
        const n = STATE.vaults.length, full = n >= STATE.max;
        view(`${titlebar("Your vaults", "home")}
          <div class="list grow" id="vl">${STATE.vaults.map((v) => `<div class="item vrow${v.vault.toLowerCase() === STATE.vault.toLowerCase() ? " on" : ""}">
              <button class="vpick" data-v="${esc(v.vault)}">${avatar(v.vault)}<div class="meta"><div class="name">${esc(v.name)}</div><div class="small">${esc(short(v.vault))}</div></div>
              <div class="right" data-bal="${esc(v.vault.toLowerCase())}">…<div class="small">${esc(SYM())}</div></div></button>
              <button class="icon-btn edit" data-ren="${esc(v.vault)}" aria-label="Rename">✎</button></div>`).join("")}</div>
          <div class="foot stack"><div class="muted center">${n} of ${STATE.max} vaults</div>
            <button class="primary" id="add"${full ? " disabled" : ""}>${full ? "10 vaults: remove one to add more" : "+ Add vault"}</button></div>`);
        app.querySelectorAll("[data-v]").forEach((b) => (b.onclick = async () => {
            if (b.dataset.v.toLowerCase() === STATE.vault.toLowerCase()) return screens.home();
            try { await bg("switchVault", { vault: b.dataset.v }); STATE = await bg("state"); toast(`Switched to ${STATE.name}`); screens.home(); } catch (e) { toast(e.message); }
        }));
        app.querySelectorAll("[data-ren]").forEach((b) => (b.onclick = () => screens.rename(b.dataset.ren)));
        $("#add").onclick = () => screens.addVault();
        bg("vaultBalances").then((m) => { for (const [a, w] of Object.entries(m)) { const el = app.querySelector(`[data-bal="${a}"]`); if (el) el.innerHTML = w == null ? `—<div class="small">${esc(SYM())}</div>` : `${esc(nf(fromWei(w, 18, 6), 4))}<div class="small">${esc(SYM())}</div>`; } }).catch(() => {});
    },
    rename(vault) {
        const v = STATE.vaults.find((x) => x.vault.toLowerCase() === vault.toLowerCase());
        view(`${titlebar("Rename vault", "accounts")}<div class="pad stack grow"><div class="muted">${esc(vault)}</div><input id="nm" maxlength="24" value="${esc(v?.name || "")}" autocomplete="off"></div>
          <div class="foot"><button class="primary" id="go" data-u="full">Save</button></div>`);
        $("#nm").focus(); $("#nm").select();
        $("#go").onclick = async () => { try { await bg("renameVault", { vault, name: $("#nm").value }); screens.accounts(); } catch (e) { toast(e.message); } };
    },
    addVault() {
        view(`${titlebar("Add a vault", "accounts")}
          <div class="pad grow stack" data-u="c16"><svg class="logo"><use href="#atom"/></svg>
            <div class="center stack" data-u="g6"><h2>One more vault</h2><div class="muted">Each vault has its own 24 words and one address on every network. They all open with your password, and you switch between them at the top.</div></div></div>
          <div class="foot stack"><button class="primary" id="new">Create a new vault</button><button id="imp">Import with 24 words</button></div>`);
        $("#new").onclick = async () => { try { const { words } = await bg("create"); screens.words(words, null); } catch (e) { toast(e.message); } };
        $("#imp").onclick = () => screens.importWords();
    },

    async receive() {
        if (!STATE?.vault) STATE = await bg("state");
        view(`${titlebar("Receive", "home")}
          <div class="pad stack grow">
            ${STATE.kind === "multi"
                ? `<div class="note info">Send <b>${esc(STATE.chain.symbol)}</b> or any token on <b>${esc(STATE.chain.name)}</b> to this address. It's the same address on every network Quantum Vault supports, so funds sent on any of them arrive safely.</div>`
                : `<div class="note info">Send <b>BNB</b> or any <b>BEP-20 token</b> on <b>BNB Smart Chain</b> to this address. It's a smart-contract address: wallets and exchanges send to it like any other.</div>`}
            <div class="origin" data-u="addr">${esc(STATE.vault)}</div>
            <button class="primary" id="cp">Copy address</button>
            ${STATE.kind === "multi"
                ? `<div class="note warn">Only networks in the network list. On any other network, nobody can move funds sent to this address.</div>`
                : `<div class="note warn">This classic vault is on BNB Chain only. Don't send from other networks (Ethereum, Base, Arbitrum…): funds sent there to this address can't be recovered.</div>`}
          </div>`);
        $("#cp").onclick = () => copy(STATE.vault, "Address");
    },

    async send(preToken = "") {
        view(`${titlebar("Send", "home")}<div class="pad"><div class="empty">Loading…</div></div>`);
        try { [OV, FEES] = await Promise.all([bg("overview"), bg("fees")]); } catch (e) { return toast(e.message); }
        const px = OV.usdPrice || 0, C = OV.chain, sym = C.symbol;
        const assets = [{ id: "bnb", symbol: sym, decimals: 18, balWei: BigInt(OV.balWei), fee: BigInt(FEES.native) },
            ...(OV.positions || []).map((r) => ({ id: r.token, symbol: r.symbol || short(r.token), decimals: null, balWei: null, fee: BigInt(FEES.token) }))];
        let sel = (preToken && assets.find((a) => a.id.toLowerCase() === preToken.toLowerCase())) || assets[0];
        const loadTok = async (a) => { if (a.id === "bnb" || a.decimals != null) return; const t = await bg("tokeninfo", { ca: a.id }); a.symbol = t.symbol || a.symbol; a.decimals = t.decimals; a.balWei = BigInt(t.bal); };
        const maxOf = (a) => (a.balWei == null ? null : a.id === "bnb" ? (a.balWei > a.fee ? a.balWei - a.fee : 0n) : a.balWei);
        view(`${titlebar("Send", "home")}
          <div class="pad stack grow">
            <div class="assetlist" id="assets" role="radiogroup" aria-label="Asset"></div>
            <input id="ca" placeholder="Other token address (0x…)" autocomplete="off" spellcheck="false">
            <input id="to" placeholder="Recipient address (0x…)" autocomplete="off" spellcheck="false">
            <div class="amtbox"><input id="amt" placeholder="0.0" inputmode="decimal" autocomplete="off"><div class="usd" id="amtUsd"></div></div>
            <div class="chips"><button data-p="25">25%</button><button data-p="50">50%</button><button data-p="75">75%</button><button data-p="100">Max</button></div>
            <div class="facts" id="facts"></div>
          </div>
          <div class="foot"><button class="primary" id="next" data-u="full">Review</button></div>`);
        const drawAssets = () => {
            $("#assets").innerHTML = assets.map((a) => `<button type="button" role="radio" aria-checked="${a === sel}" class="item asset${a === sel ? " on" : ""}" data-a="${esc(a.id)}">
                ${a.id === "bnb" ? coinIcon(C) : tokIcon(a.id, a.symbol)}<div class="meta"><div class="name">${esc(a.symbol)}</div></div>
                <div class="right">${a.balWei == null ? "…" : esc(nf(fromWei(a.balWei, a.decimals, 6), 6))}<div class="small">${a.id === "bnb" && px ? usd(Number(fromWei(a.balWei, 18, 18)) * px) : ""}</div></div></button>`).join("");
        };
        $("#assets").onclick = (e) => { const b = e.target.closest("[data-a]"); if (b) pick(b.dataset.a); };
        const draw = () => {
            const fee = sel.fee, max = maxOf(sel), bnbBal = BigInt(OV.balWei);
            const d = sel.decimals;
            $("#facts").innerHTML = sel.balWei == null ? `<div><span>Balance</span><b>…</b></div>` :
                `<div><span>Available</span><b>${fromWei(sel.balWei, d)} ${esc(sel.symbol)}${sel.id === "bnb" && px ? ` (≈ ${usd(Number(fromWei(sel.balWei, 18, 18)) * px)})` : ""}</b></div>
                 <div><span>Network fee</span><b>${fromWei(fee, 18)} ${esc(sym)}${px ? ` (≈ ${usd(Number(fromWei(fee, 18, 18)) * px)})` : ""}</b></div>
                 <div class="hl"><span>You can send up to</span><b>${fromWei(max, d)} ${esc(sel.symbol)}</b></div>
                 ${FEES.activate ? `<div class="note info" data-u="block">Your first send on ${esc(C.name)} also activates the vault here. That is part of this fee, once.</div>` : ""}
                 ${sel.id !== "bnb" && bnbBal < fee ? `<div class="note bad" data-u="block">Add a little ${esc(sym)} to pay the network fee.</div>` : ""}`;
            let v = null; try { v = sel.id === "bnb" && $("#amt").value ? Number(fromWei(toWei($("#amt").value, 18), 18, 18)) : null; } catch { v = null; }
            $("#amtUsd").textContent = v && px ? `≈ ${usd(v * px)}` : "";
        };
        const pick = async (id) => {
            sel = assets.find((a) => a.id === id); $("#amt").value = ""; drawAssets(); draw();
            try { await loadTok(sel); drawAssets(); draw(); } catch (e) { toast(e.message); }
        };
        $("#ca").onchange = async () => {
            const ca = $("#ca").value.trim(); if (!ca) return; if (!isAddr(ca)) return toast("Enter a token address (0x…)");
            let a = assets.find((x) => x.id.toLowerCase() === ca.toLowerCase());
            if (!a) { a = { id: ca, symbol: short(ca), decimals: null, balWei: null, fee: BigInt(FEES.token) }; assets.push(a); }
            $("#ca").value = ""; await pick(a.id);
        };
        $("#amt").oninput = draw;
        app.querySelector(".chips").onclick = (e) => {
            const b = e.target.closest("[data-p]"); if (!b) return;
            const m = maxOf(sel); if (m == null) return toast("Reading balance…");
            $("#amt").value = fromWei((m * BigInt(b.dataset.p)) / 100n, sel.decimals, sel.decimals); draw();
        };
        drawAssets(); draw();
        Promise.all(assets.filter((a) => a.id !== "bnb").map((a) => loadTok(a).catch(() => {}))).then(() => { drawAssets(); draw(); });
        $("#next").onclick = () => {
            const to = $("#to").value.trim();
            if (!isAddr(to)) return toast("Enter the recipient's 0x address.");
            if (sel.balWei == null) return toast("Reading balance…");
            let v; try { v = toWei($("#amt").value, sel.decimals); } catch (e) { return toast(e.message); }
            if (v <= 0n) return toast("Enter an amount above 0.");
            if (v > maxOf(sel)) return toast(`You can send up to ${fromWei(maxOf(sel), sel.decimals)} ${sel.symbol}.`);
            screens.review({ asset: sel, to, value: v, px, C });
        };
    },

    review({ asset, to, value, px, C }) {
        const amt = fromWei(value, asset.decimals);
        const usdAmt = asset.id === "bnb" && px ? usd(Number(fromWei(value, 18, 18)) * px) : "";
        view(`${titlebar("Review", "send")}
          <div class="pad stack grow">
            <div class="review-amt"><div class="muted">You're sending</div><div class="big">${esc(amt)} ${esc(asset.symbol)}</div><div class="muted">${usdAmt}</div></div>
            <div class="facts">
              <div><span>To</span><b>${esc(to)}</b></div>
              <div><span>Network</span><b>${esc(C.name)}</b></div>
              <div><span>Network fee</span><b>${fromWei(asset.fee, 18)} ${esc(C.symbol)}${px ? ` (≈ ${usd(Number(fromWei(asset.fee, 18, 18)) * px)})` : ""}</b></div>
              <div><span>Signed with</span><b>one-time key #${OV.nextLeaf + 1}</b></div>
            </div>
            <div class="note info">Signed on this device with a quantum-resistant one-time key. The relayer can only deliver exactly this transfer.</div>
          </div>
          <div class="foot"><button class="primary" id="go" data-u="full">Sign and send</button></div>`);
        $("#go").onclick = async () => {
            screens.progress(`Sending ${amt} ${asset.symbol}`);
            try {
                const r = await bg("send", { asset: asset.id, to, amount: value.toString() });
                screens.result(r.ok, r.ok ? `Sent ${amt} ${asset.symbol}` : (r.reason || "Not sent"), r.hash, r.simulatedOnly);
            } catch (e) { screens.result(false, e.message); }
        };
    },

    progress(title) {
        view(`<div class="pad grow stack" data-u="c10"><svg class="logo spin"><use href="#atom"/></svg>
          <h2 class="center">${esc(title)}</h2>
          <div class="steps" id="steps"><div class="now"><i></i>Signing with your one-time key</div><div><i></i>Dry run</div><div><i></i>Private send</div><div><i></i>On-chain check</div></div></div>`);
        let n = 0; const els = [...app.querySelectorAll("#steps div")];
        const t = setInterval(() => { if (!document.body.contains(els[0])) return clearInterval(t); n = Math.min(n + 1, els.length - 1); els.forEach((e, i) => (e.className = i < n ? "done-s" : i === n ? "now" : "")); }, 1100);
    },

    result(ok, text, hash, kept) {
        view(`<div class="pad grow"><div class="done"><div class="ring ${ok ? "ok" : "bad"}">${ok ? "✓" : "✕"}</div><h2>${esc(text)}</h2>
            ${scan(hash) ? `<a href="${scan(hash)}" target="_blank" rel="noopener">View on the explorer</a>` : ""}
            ${!ok && kept ? `<div class="muted">Nothing was sent, and your one-time key wasn't used.</div>` : ""}</div></div>
          <div class="foot"><button class="primary" id="done" data-u="full">Done</button></div>`);
        $("#done").onclick = () => screens.home(ok ? "activity" : "tokens");
    },

    async settings() {
        STATE = await bg("state");
        const s = await bg("sites");
        view(`${titlebar("Settings", "home")}
          <div class="pad stack grow">
            <div class="facts"><div><span>${esc(STATE.name)}</span><b>${esc(STATE.vault)}</b></div></div>
            <label class="muted" for="al">Auto-lock after</label>
            <select id="al"><option value="5">5 minutes</option><option value="15">15 minutes</option><option value="60">1 hour</option><option value="240">4 hours</option></select>
            <div class="muted" data-u="mt6">Connected sites</div>
            <div class="stack" id="sites">${Object.keys(s).length ? Object.keys(s).map((o) => `<div class="origin"><span class="grow">${esc(o)}</span><button class="ghost" data-dis="${esc(o)}">Disconnect</button></div>`).join("") : `<div class="muted">None yet.</div>`}</div>
            <div class="muted" data-u="mt6">Independent mode</div>
            <div class="note info" id="gas">Reading your gas wallet…</div>
            <select id="relay"><option value="auto">Send through qvault.finance, or my gas wallet if it's down</option><option value="own">Always send from my gas wallet</option></select>
            <button id="lock"><svg width="15" height="15" class="ico"><use href="#i-lock"/></svg> Lock now</button>
            <button id="reveal">Show my 24 words</button>
            <button id="site">Open qvault.finance</button>
            <button class="danger" id="remove">Remove ${esc(STATE.name)} from this device</button>
            <div class="muted center">Quantum Vault ${esc(chrome.runtime.getManifest().version)}</div>
          </div>`);
        $("#al").value = String(STATE.autoLock);
        bg("gasWallet").then((g) => {
            if (!g.address) { $("#gas").textContent = "Your gas wallet is created the next time you unlock."; return; }
            const bal = fromWei(g.bal, 18);
            $("#gas").innerHTML = `If qvault.finance is ever down, your sends go out from this small wallet and your vault pays the gas back each time. It has the same address on every network: keep a little of each network's coin in it where you use Quantum Vault.
              <div class="origin" data-u="mt6"><span class="grow">${esc(g.address)}</span><button class="ghost" id="cpGas">Copy</button></div>
              <div data-u="mt6">Balance on ${esc(g.chain.name)}: <b>${esc(bal)} ${esc(g.chain.symbol)}</b>${BigInt(g.bal) > 0n ? ` <button class="ghost" id="sweep">Move it to the vault</button>` : ""}</div>`;
            $("#relay").value = g.relay;
            $("#cpGas").onclick = () => copy(g.address, "Gas wallet address");
            $("#sweep")?.addEventListener("click", async () => { try { await bg("sweepGas"); toast("Sent to your vault"); screens.settings(); } catch (e) { toast(e.message); } });
        }).catch((e) => { $("#gas").textContent = e.message; });
        $("#relay").onchange = async () => { await bg("setRelay", { relay: $("#relay").value }); toast("Saved"); };
        $("#al").onchange = async () => { await bg("setAutoLock", { minutes: $("#al").value }); toast("Saved"); };
        app.querySelectorAll("[data-dis]").forEach((b) => (b.onclick = async () => { await bg("disconnect", { origin: b.dataset.dis }); screens.settings(); }));
        $("#lock").onclick = async () => { await bg("lock"); screens.unlock(); };
        $("#site").onclick = () => chrome.tabs.create({ url: "https://qvault.finance" });
        $("#reveal").onclick = () => screens.askPassword(`Show the 24 words of ${STATE.name}`, "Make sure nobody can see your screen.", async (password) => {
            const { words } = await bg("reveal", { password });
            view(`${titlebar(`${STATE.name}: 24 words`, "settings")}<div class="pad stack"><div class="note warn">Anyone with these words controls your vault.</div><ol class="words">${words.split(" ").map((w) => `<li>${esc(w)}</li>`).join("")}</ol></div>`);
        });
        const last = STATE.vaults.length <= 1;
        $("#remove").onclick = () => screens.askPassword(`Remove ${STATE.name}`, last
            ? "The vault and its funds stay on-chain. You'll need your 24 words to open it again. Move any coins out of the gas wallet first: it is removed too."
            : "Only this vault is removed from this device. Its funds stay on-chain, and your other vaults stay here. You'll need its 24 words to add it again.", async (password) => {
            const r = await bg("removeVault", { vault: STATE.vault, password }); STATE = await bg("state"); toast("Removed from this device");
            r.left ? screens.home() : screens.welcome();
        }, "Remove");
    },

    askPassword(title, text, fn, label = "Continue") {
        view(`${titlebar(title, "settings")}<div class="pad stack grow"><div class="muted">${esc(text)}</div><input type="password" id="p" placeholder="Password" autocomplete="current-password"></div>
          <div class="foot"><button class="primary" id="go" data-u="full">${esc(label)}</button></div>`);
        $("#p").focus();
        $("#go").onclick = async () => { try { await fn($("#p").value); } catch (e) { toast(e.message); } };
    },

    /* dApp approvals (opened as a small window by the background) */
    async approve(id) {
        const req = await bg("request", { id });
        if (!req) { view(`<div class="pad grow"><div class="done"><h2>This request has expired</h2></div></div><div class="foot"><button id="x" data-u="full">Close</button></div>`); $("#x").onclick = () => window.close(); return; }
        if (STATE.locked) return screens.unlock(() => screens.approve(id));
        const host = req.origin.replace(/^https?:\/\//, "");
        if (req.kind === "connect") {
            view(`<div class="pad stack grow" data-u="g14"><svg class="logo"><use href="#atom"/></svg>
                <h2 class="center">Connect to ${esc(host)}?</h2>
                <div class="origin">${esc(req.origin)}</div>
                <div class="facts"><div><span>${esc(STATE.name || "Vault")}</span><b>${esc(short(STATE.vault))}</b></div></div>
                <div class="note info">The site will see your vault address and balances. It can't move anything without asking you here first.</div></div>
              <div class="foot row"><button id="no">Reject</button><button class="primary" id="yes">Connect</button></div>`);
        } else {
            const C = req.chain || STATE.chain;
            let px = 0; try { const o = await bg("overview"); if (o.chain?.id === C.id) px = o.usdPrice || 0; } catch { /* no price */ }
            const value = BigInt(req.tx.value || 0);
            const data = req.tx.data || "0x";
            view(`<div class="pad stack grow" data-u="g12">
                <h2>Transaction request</h2>
                <div class="origin">${esc(req.origin)}</div>
                <div class="review-amt"><div class="big">${esc(fromWei(value, 18))} ${esc(C.symbol)}</div><div class="muted">${px ? usd(Number(fromWei(value, 18, 18)) * px) : ""}</div></div>
                <div class="facts">
                  <div><span>Network</span><b>${esc(C.name)}</b></div>
                  <div><span>To</span><b>${esc(req.tx.to)}</b></div>
                  <div><span>Action</span><b>${data === "0x" ? "Transfer" : `Contract call ${esc(data.slice(0, 10))}`}</b></div>
                  <div><span>Network fee</span><b id="fee">Estimating…</b></div>
                </div>
                <div id="warn"></div></div>
              <div class="foot row"><button id="no">Reject</button><button class="primary" id="yes">Approve</button></div>`);
            bg("estimate", { id }).then((e) => {
                if (!e) return;
                if (e.ok) $("#fee").textContent = `${fromWei(e.fee, 18)} ${C.symbol}${px ? ` (≈ ${usd(Number(fromWei(e.fee, 18, 18)) * px)})` : ""}${e.activate ? ", includes activation" : ""}`;
                else { $("#fee").textContent = "Unknown"; $("#warn").innerHTML = `<div class="note bad">This transaction is likely to fail: ${esc(e.reason)}</div>`; }
            });
        }
        $("#no").onclick = async () => { await bg("reject", { id }); window.close(); };
        $("#yes").onclick = async () => {
            if (req.kind === "connect") { await bg("approve", { id }); return window.close(); }
            screens.progress("Sending the transaction");
            try {
                const r = await bg("approve", { id });
                screens.result(r.ok, r.ok ? "Transaction sent" : (r.reason || "Not sent"), r.hash, r.simulatedOnly);
                $("#done").textContent = "Close"; $("#done").onclick = () => window.close();
            } catch (e) { screens.result(false, e.message); $("#done").onclick = () => window.close(); }
        };
    },
};

screens.start().catch((e) => view(`<div class="pad"><div class="note bad">${esc(e.message)}</div></div>`));
