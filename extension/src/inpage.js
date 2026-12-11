// Quantum Vault page provider (runs in the page's own JavaScript world).
// EIP-1193 provider + EIP-6963 announcement. It holds no secrets: every request is passed to the extension,
// which asks the user before connecting a site or sending a transaction.
(() => {
    if (window.qvault) return;
    const listeners = new Map();
    const pending = new Map();
    let n = 0;
    const emit = (event, data) => (listeners.get(event) || []).slice().forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } });

    window.addEventListener("message", (e) => {
        if (e.source !== window || e.data?.target !== "qvault-inpage") return;
        const m = e.data;
        if (m.kind === "result") {
            const p = pending.get(m.id); if (!p) return;
            pending.delete(m.id);
            if (m.error) p.reject(Object.assign(new Error(m.error.message || "Request failed"), { code: m.error.code ?? 4001 }));
            else p.resolve(m.result);
        } else if (m.kind === "event") {
            if (m.event === "accountsChanged") provider.selectedAddress = m.data?.[0] || null;
            if (m.event === "chainChanged") setChain(m.data);
            emit(m.event, m.data);
        }
    });

    const provider = {
        isQVault: true,
        isMetaMask: false,
        chainId: "0x38",
        networkVersion: "56",
        selectedAddress: null,
        isConnected: () => true,
        request({ method, params } = {}) {
            if (typeof method !== "string") return Promise.reject(Object.assign(new Error("Invalid request"), { code: -32600 }));
            const id = `qv${Date.now()}${++n}`;
            return new Promise((resolve, reject) => {
                pending.set(id, { resolve, reject });
                window.postMessage({ target: "qvault-content", id, method, params: params ?? [] }, window.location.origin);
            }).then((r) => { if (method === "eth_requestAccounts" || method === "eth_accounts") provider.selectedAddress = r?.[0] || null; return r; });
        },
        on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); return provider; },
        removeListener(event, fn) { listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn)); return provider; },
        off(event, fn) { return provider.removeListener(event, fn); },
        // legacy dApps
        enable() { return provider.request({ method: "eth_requestAccounts" }); },
        send(a, b) { return typeof a === "string" ? provider.request({ method: a, params: b }) : provider.sendAsync(a, b); },
        sendAsync(payload, cb) { provider.request(payload).then((result) => cb(null, { id: payload.id, jsonrpc: "2.0", result }), (err) => cb(err)); },
    };
    // the network is chosen in the extension (or by the site through wallet_switchEthereumChain)
    const setChain = (id) => { if (typeof id === "string" && /^0x[0-9a-f]+$/i.test(id)) { provider.chainId = id; provider.networkVersion = String(parseInt(id, 16)); } };
    provider.request({ method: "eth_chainId" }).then(setChain, () => {});
    Object.defineProperty(window, "qvault", { value: provider, writable: false });
    if (!window.ethereum) window.ethereum = provider;   // never push another wallet aside

    // EIP-6963: let dApps list Quantum Vault next to other wallets
    const info = Object.freeze({
        uuid: crypto.randomUUID(), name: "Quantum Vault", rdns: "finance.qvault",
        icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230A0D18'/%3E%3Cg fill='none' stroke-width='3.2'%3E%3Cellipse cx='32' cy='32' rx='25' ry='9' stroke='%23E3B565'/%3E%3Cellipse cx='32' cy='32' rx='25' ry='9' stroke='%23C77D4A' transform='rotate(60 32 32)'/%3E%3Cellipse cx='32' cy='32' rx='25' ry='9' stroke='%237FD6FF' transform='rotate(-60 32 32)'/%3E%3C/g%3E%3Ccircle cx='32' cy='32' r='5.5' fill='%237FD6FF'/%3E%3C/svg%3E",
    });
    const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
    window.addEventListener("eip6963:requestProvider", announce);
    announce();
})();
