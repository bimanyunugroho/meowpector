// Isolated-world relay: forwards captured bodies and JS errors from hook.js to the background.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__meowpector__ !== true) return;
    try {
      const p = api.runtime.sendMessage({ type: "CAPTURE", payload: ev.data.payload });
      if (p && p.catch) p.catch(() => {});
    } catch (_) {
      // The extension was reloaded; this page keeps the old content script until refresh.
    }
  });
})();
