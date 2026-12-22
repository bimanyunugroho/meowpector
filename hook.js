// Runs in the page's own JavaScript world (MAIN) at document_start. It wraps fetch/XHR to read
// bodies and listens for JS errors. Timing, status and headers come from webRequest in background.js.
(() => {
  "use strict";
  if (window.__meowpectorHook) return;
  Object.defineProperty(window, "__meowpectorHook", { value: true });

  const TAG = "__meowpector__";
  const MAX_BODY = 2 * 1024 * 1024;
  const NOT_READABLE = /event-stream|octet-stream|multipart|^image\/|^audio\/|^video\/|^font\/|pdf|zip|protobuf/i;
  const target = location.origin && location.origin !== "null" ? location.origin : "*";
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const send = (payload) => { try { window.postMessage({ [TAG]: true, payload }, target); } catch (_) {} };
  const clip = (s, n) => { s = String(s ?? ""); return s.length > n ? `${s.slice(0, n)}…` : s; };
  const absolute = (u) => { try { return new URL(String(u), location.href).href; } catch (_) { return String(u); } };
  const byteLength = (s) => { try { return encoder.encode(s).length; } catch (_) { return s.length; } };

  function bodyText(b) {
    try {
      if (b == null) return null;
      if (typeof b === "string") return b;
      if (b instanceof URLSearchParams) return b.toString();
      if (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) return decoder.decode(b);
    } catch (_) {}
    return null;
  }

  // FormData is kept as [name, value] pairs. Files are described, never read.
  function formFields(b) {
    if (typeof FormData === "undefined" || !(b instanceof FormData)) return null;
    try {
      return [...b.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `[file] ${v.name || "blob"} (${v.type || "unknown"}, ${v.size} B)`]);
    } catch (_) { return null; }
  }

  function reportBody(base, text) {
    const endedAt = Date.now();
    if (text == null) return send({ kind: "body", ...base, endedAt, resBody: null });
    const truncated = text.length > MAX_BODY;
    send({ kind: "body", ...base, endedAt, resBody: truncated ? text.slice(0, MAX_BODY) : text, size: byteLength(text), truncated });
  }

  // ---------- fetch ----------
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function (input, init) {
      const startedAt = Date.now();
      let method = "GET";
      let url = "";
      try {
        const isRequest = typeof Request !== "undefined" && input instanceof Request;
        method = String((init && init.method) || (isRequest ? input.method : "GET")).toUpperCase();
        url = absolute(isRequest ? input.url : input);
      } catch (_) {}
      const body = init && init.body;
      const base = { method, url, startedAt, reqBody: bodyText(body), reqForm: formFields(body) };
      const pending = nativeFetch.apply(this, arguments);
      pending.then((res) => {
        if (res.redirected) base.finalUrl = res.url;
        const type = res.headers.get("content-type") || "";
        if (NOT_READABLE.test(type) || res.type === "opaque") {
          return send({ kind: "body", ...base, status: res.status, resBody: null, skipped: true });
        }
        res.clone().text().then((t) => reportBody({ ...base, status: res.status }, t), () => reportBody(base, null));
      }, () => {});
      return pending;
    };
  }

  // ---------- XHR ----------
  const proto = XMLHttpRequest.prototype;
  const nativeOpen = proto.open;
  const nativeSend = proto.send;

  proto.open = function (method, url) {
    this.__meowpector = { method: String(method).toUpperCase(), url: absolute(url) };
    return nativeOpen.apply(this, arguments);
  };

  proto.send = function (body) {
    const info = this.__meowpector;
    if (info) {
      info.startedAt = Date.now();
      info.reqBody = bodyText(body);
      info.reqForm = formFields(body);
      this.addEventListener("loadend", () => {
        if (this.status === 0) return; // network failure: webRequest reports it
        const base = { ...info, status: this.status };
        if (this.responseURL && this.responseURL !== info.url) base.finalUrl = this.responseURL;
        try {
          const rt = this.responseType;
          if (rt === "" || rt === "text") return reportBody(base, this.responseText);
          if (rt === "json") return reportBody(base, this.response == null ? null : JSON.stringify(this.response));
          send({ kind: "body", ...base, resBody: null, skipped: true });
        } catch (_) {
          send({ kind: "body", ...base, resBody: null });
        }
      });
    }
    return nativeSend.apply(this, arguments);
  };

  // ---------- JS errors ----------
  const describe = (v) => {
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    if (typeof v === "string") return v;
    try { const s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch (_) { return String(v); }
  };

  function reportConsole(level, message, extra = {}) {
    send({
      kind: "console",
      level,
      ts: Date.now(),
      message: clip(message, 600),
      source: extra.source || "",
      line: extra.line || null,
      stack: clip(extra.stack || "", 1200)
    });
  }

  for (const level of ["error", "warn"]) {
    const native = console[level];
    console[level] = function (...args) {
      try {
        const err = args.find((a) => a instanceof Error);
        reportConsole(level, args.map(describe).join(" "), { stack: err ? err.stack : "" });
      } catch (_) {}
      return native.apply(this, args);
    };
  }

  window.addEventListener("error", (e) => {
    reportConsole("uncaught", e.message || "Uncaught error", {
      source: e.filename, line: e.lineno, stack: e.error && e.error.stack
    });
  });

  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    reportConsole("rejection", r instanceof Error ? `${r.name}: ${r.message}` : `Unhandled rejection: ${describe(r)}`, {
      stack: r && r.stack
    });
  });
})();
