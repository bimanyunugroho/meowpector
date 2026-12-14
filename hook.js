// Runs in the page's own JavaScript world (MAIN) at document_start, so it wraps
// fetch/XHR before any app code runs. It only reads response bodies; timing,
// status and headers come from the webRequest API in background.js.
(() => {
  "use strict";
  if (window.__meowpectorHook) return;
  Object.defineProperty(window, "__meowpectorHook", { value: true });

  const TAG = "__meowpector__";
  const MAX_BODY = 2 * 1024 * 1024;
  const NOT_READABLE = /event-stream|octet-stream|multipart|^image\/|^audio\/|^video\/|^font\/|pdf|zip|protobuf/i;
  const target = location.origin && location.origin !== "null" ? location.origin : "*";
  const encoder = new TextEncoder();

  const absolute = (u) => { try { return new URL(String(u), location.href).href; } catch (_) { return String(u); } };
  const byteLength = (s) => { try { return encoder.encode(s).length; } catch (_) { return s.length; } };
  const decoder = new TextDecoder();
  const bodyText = (b) => {
    try {
      if (b == null) return null;
      if (typeof b === "string") return b;
      if (b instanceof URLSearchParams) return b.toString();
      if (b instanceof ArrayBuffer) return decoder.decode(b);
      if (ArrayBuffer.isView(b)) return decoder.decode(b);
    } catch (_) {}
    return null;
  };
  // FormData as [[name, value]] pairs; files are described, never read.
  const formFields = (b) => {
    if (typeof FormData === "undefined" || !(b instanceof FormData)) return null;
    try {
      return [...b.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `[file] ${v.name || "blob"} (${v.type || "unknown"}, ${v.size} B)`]);
    } catch (_) { return null; }
  };
  const post = (payload) => { try { window.postMessage({ [TAG]: true, payload }, target); } catch (_) {} };

  function withBody(base, text) {
    base.endedAt = Date.now();
    if (text == null) return post({ ...base, resBody: null });
    const truncated = text.length > MAX_BODY;
    post({ ...base, resBody: truncated ? text.slice(0, MAX_BODY) : text, size: byteLength(text), truncated });
  }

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
      const base = { method, url, startedAt, reqBody: bodyText(init && init.body), reqForm: formFields(init && init.body) };
      const pending = nativeFetch.apply(this, arguments);
      pending.then((res) => {
        if (res.redirected) base.finalUrl = res.url;
        const type = res.headers.get("content-type") || "";
        if (NOT_READABLE.test(type) || res.type === "opaque") return post({ ...base, status: res.status, resBody: null, skipped: true });
        res.clone().text().then((t) => withBody({ ...base, status: res.status }, t), () => withBody(base, null));
      }, () => post({ ...base, failed: true }));
      return pending;
    };
  }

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
        const base = { ...info, status: this.status };
        if (this.responseURL && this.responseURL !== info.url) base.finalUrl = this.responseURL;
        if (this.status === 0) return post({ ...base, failed: true });
        try {
          const rt = this.responseType;
          if (rt === "" || rt === "text") return withBody(base, this.responseText);
          if (rt === "json") return withBody(base, this.response == null ? null : JSON.stringify(this.response));
          post({ ...base, resBody: null, skipped: true });
        } catch (_) {
          post({ ...base, resBody: null });
        }
      });
    }
    return nativeSend.apply(this, arguments);
  };
})();
