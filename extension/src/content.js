// Quantum Vault bridge (isolated content-script world): page provider ⇄ extension background.
// The background decides the site's origin from the tab itself, not from anything this page sends.
window.addEventListener("message", async (e) => {
    if (e.source !== window || e.data?.target !== "qvault-content") return;
    const { id, method, params } = e.data;
    const reply = (msg) => window.postMessage({ target: "qvault-inpage", kind: "result", id, ...msg }, window.location.origin);
    try {
        const r = await chrome.runtime.sendMessage({ type: "dapp", reqId: id, payload: { method, params } });
        if (!r?.ok) return reply({ error: { code: r?.code ?? 4001, message: r?.error || "Request failed" } });
        if (r.pending) return;   // answered later by the approval window (qvault-result below)
        reply({ result: r.result });
    } catch {
        reply({ error: { code: 4900, message: "Quantum Vault isn't available. Reload the page." } });
    }
});
chrome.runtime.onMessage.addListener((m) => {
    if (m?.type === "qvault-result") {
        window.postMessage({ target: "qvault-inpage", kind: "result", id: m.reqId, result: m.result, error: m.error }, window.location.origin);
    } else if (m?.type === "qvault-event" && (!m.onlyOrigin || m.onlyOrigin === window.location.origin)) {
        window.postMessage({ target: "qvault-inpage", kind: "event", event: m.event, data: m.data }, window.location.origin);
    }
});
