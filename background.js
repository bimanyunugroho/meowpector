// Meowpector capture service.
// Records XHR/Fetch traffic per tab through webRequest (accurate timing, status, headers)
// and merges in response bodies relayed from hook.js. State is mirrored to
// storage.session so it survives MV3 service-worker restarts.
"use strict";

const api = globalThis.browser ?? globalThis.chrome;

const MAX_ENTRIES = 500;      // per tab, oldest dropped first
const MAX_QUEUE = 50;         // bodies waiting for their webRequest entry, per key
const MATCH_WINDOW = 5000;    // ms tolerance when pairing a body with its request
const STORE_BODY = 32 * 1024; // body bytes kept when persisting
const NOTIFY_MS = 120;
const PERSIST_MS = 1000;

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]); // OPTIONS/HEAD (preflight etc.) are ignored
const STALE_MS = 10 * 60 * 1000; // pending this long after a restart = completion was never observed

const FILTER = { urls: ["<all_urls>"], types: ["main_frame", "xmlhttprequest"] };
const XHR_ONLY = { urls: ["<all_urls>"], types: ["xmlhttprequest"] };

// Chrome needs "extraHeaders" to expose Cookie/Authorization etc.; Firefox rejects the flag.
const EXTRA = api.webRequest.OnBeforeSendHeadersOptions &&
  Object.values(api.webRequest.OnBeforeSendHeadersOptions).includes("extraHeaders") ? ["extraHeaders"] : [];

let seq = Date.now(); // ids stay unique across worker restarts
let settings = { paused: false, preserve: false };
const tabs = new Map();     // tabId -> { pageId, pageUrl, pages, n, entries, queue }
const inflight = new Map(); // requestId -> entry
const ports = new Map();    // port -> tabId

const quiet = (p) => { if (p && p.catch) p.catch(() => {}); };
const headerValue = (list, name) => {
  const h = (list || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : null;
};

function store(tabId) {
  let st = tabs.get(tabId);
  if (!st) {
    st = { pageId: 1, pageUrl: "", pages: {}, n: 0, entries: [], queue: new Map() };
    tabs.set(tabId, st);
  }
  return st;
}

function decodeBody(rb) {
  if (!rb) return null;
  if (rb.formData) {
    return Object.entries(rb.formData)
      .flatMap(([k, v]) => [].concat(v).map((x) => `${encodeURIComponent(k)}=${encodeURIComponent(x)}`))
      .join("&");
  }
  if (rb.raw) {
    const dec = new TextDecoder();
    const text = rb.raw.map((p) => (p.bytes ? dec.decode(p.bytes) : "")).join("");
    return text || null;
  }
  return null;
}

function parseStatusLine(line) {
  const m = /^(HTTP\/[\d.]+)\s+\d+\s*(.*)$/.exec(line || "");
  return m ? { httpVersion: m[1], statusText: m[2] || "" } : { httpVersion: "", statusText: "" };
}

// ---------- outgoing data ----------

function summary(e) {
  return {
    id: e.id, n: e.n, pageId: e.pageId,
    method: e.method, url: e.url,
    status: e.status, statusText: e.statusText, state: e.state, error: e.error,
    startTs: e.startTs, durationMs: e.durationMs,
    size: e.resSize, mime: e.mime, encoding: e.encoding, fromCache: e.fromCache,
    redirected: e.redirects && e.redirects.length ? e.redirects.map((r) => r.status).join(" → ") : "",
    bodyKey: e.reqBody ? e.reqBody.slice(0, 500) : ""
  };
}

function snapshot(tabId) {
  const st = tabs.get(tabId);
  return {
    type: "update", tabId, settings,
    pageUrl: st ? st.pageUrl : "",
    pages: st ? st.pages : {},
    entries: st ? st.entries.map(summary) : []
  };
}

function publicEntry(e) {
  const { requestId, bodyAttached, ...rest } = e;
  return rest;
}

// ---------- notify / badge / persist (throttled) ----------

const dirty = new Set();
let notifyTimer = null;
let persistTimer = null;

function changed(tabId) {
  dirty.add(tabId);
  if (!notifyTimer) notifyTimer = setTimeout(flush, NOTIFY_MS);
  if (!persistTimer) persistTimer = setTimeout(persist, PERSIST_MS);
}

function flush() {
  notifyTimer = null;
  for (const tabId of dirty) {
    paintBadge(tabId);
    const msg = snapshot(tabId);
    for (const [port, t] of ports) {
      if (t !== tabId) continue;
      try { port.postMessage(msg); } catch (_) { ports.delete(port); }
    }
  }
  dirty.clear();
}

function paintBadge(tabId) {
  const st = tabs.get(tabId);
  const entries = st ? st.entries : [];
  const failed = entries.some((e) => (e.state === "error" && !/abort/i.test(e.error || "")) || e.status >= 400);
  const text = entries.length ? (entries.length > 999 ? "999+" : String(entries.length)) : "";
  quiet(api.action.setBadgeText({ tabId, text }));
  quiet(api.action.setBadgeBackgroundColor({ tabId, color: failed ? "#C4544A" : "#34466F" }));
  if (api.action.setBadgeTextColor) quiet(api.action.setBadgeTextColor({ tabId, color: "#FFFFFF" }));
}

function storable(e) {
  const { bodyAttached, ...out } = e;
  out.bodyAttached = bodyAttached;
  if (out.resBody && out.resBody.length > STORE_BODY) {
    out.resBody = out.resBody.slice(0, STORE_BODY);
    out.bodyTruncated = true;
  }
  if (out.reqBody && out.reqBody.length > STORE_BODY) out.reqBody = out.reqBody.slice(0, STORE_BODY);
  return out;
}

async function persist() {
  persistTimer = null;
  if (!api.storage.session) return;
  const data = {};
  for (const [tabId, st] of tabs) {
    data[tabId] = { pageId: st.pageId, pageUrl: st.pageUrl, pages: st.pages, n: st.n, entries: st.entries.map(storable) };
  }
  try {
    await api.storage.session.set({ capture: data });
  } catch (_) {
    // Over quota: keep metadata, drop bodies.
    for (const st of Object.values(data)) {
      for (const e of st.entries) { e.resBody = null; e.reqBody = e.reqBody ? e.reqBody.slice(0, 2048) : null; }
    }
    try { await api.storage.session.set({ capture: data }); } catch (_) {}
  }
}

async function restore() {
  try {
    const local = await api.storage.local.get("settings");
    if (local.settings) settings = { ...settings, ...local.settings };
    if (!api.storage.session) return;
    const { capture } = await api.storage.session.get("capture");
    if (!capture) return;
    const now = Date.now();
    for (const [id, saved] of Object.entries(capture)) {
      for (const e of saved.entries) {
        if (e.state !== "pending") continue;
        // webRequest ids survive worker restarts, so completion events can still be matched.
        if (e.requestId && now - e.startTs < STALE_MS) inflight.set(e.requestId, e);
        else e.state = "unknown";
      }
      tabs.set(Number(id), { ...saved, queue: new Map() });
    }
  } catch (_) {}
}

// Every listener waits for restore(), so events that woke the worker are applied
// to the restored state in their original order instead of racing it.
let restored = false;
const ready = restore().finally(() => { restored = true; });
const whenReady = (fn) => (...args) => { if (restored) fn(...args); else ready.then(() => fn(...args)); };

// ---------- body pairing ----------

function attachBody(e, b) {
  e.bodyAttached = true;
  if (e.reqBody == null && b.reqBody != null) e.reqBody = b.reqBody;
  if (b.reqForm) e.reqForm = b.reqForm;
  e.resBody = b.resBody ?? null;
  if (b.size != null) e.resSize = b.size;
  e.bodyTruncated = !!b.truncated;
  e.bodySkipped = !!b.skipped;
}

// hook.js always reports the URL and method the page asked for, which is what an entry keeps
// even when the browser followed redirects.
const bodyMatches = (e, p) => e.url === p.url && e.method === p.method;

function onBody(tabId, p) {
  if (!p || !p.url || !p.method || !METHODS.has(p.method)) return;
  const st = store(tabId);
  let best = null;
  let gap = Infinity;
  for (const e of st.entries) {
    if (e.bodyAttached || !bodyMatches(e, p)) continue;
    const d = Math.abs(e.startTs - (p.startedAt || e.startTs));
    if (d < gap) { gap = d; best = e; }
  }
  if (best && gap <= MATCH_WINDOW) {
    attachBody(best, p);
    // Completion event was lost (e.g. worker restarted with stale state): the page saw the result.
    if (best.state !== "done" && !inflight.has(best.requestId) && p.status) {
      best.state = "done";
      best.status = p.status;
      best.error = null;
      if (p.endedAt) best.durationMs = Math.max(0, Math.round(p.endedAt - best.startTs));
    }
    changed(tabId);
    return;
  }
  const key = p.url;
  const q = st.queue.get(key) || [];
  q.push(p);
  if (q.length > MAX_QUEUE) q.shift();
  st.queue.set(key, q);
}

function takeQueued(st, e) {
  const q = st.queue.get(e.url);
  if (!q || !q.length) return;
  const i = q.findIndex((p) => bodyMatches(e, p) && Math.abs((p.startedAt || e.startTs) - e.startTs) <= MATCH_WINDOW);
  if (i >= 0) attachBody(e, q.splice(i, 1)[0]);
}

// ---------- navigation ----------

function onNavigate(tabId, url) {
  const st = store(tabId);
  st.pageId += 1;
  st.pageUrl = url;
  if (!settings.preserve) {
    st.entries = [];
    st.n = 0;
    st.pages = {};
    st.queue.clear();
    for (const [k, v] of inflight) if (v.tabId === tabId) inflight.delete(k);
  }
  st.pages[st.pageId] = url;
  const ids = Object.keys(st.pages).map(Number).sort((a, b) => a - b);
  while (ids.length > 50) delete st.pages[ids.shift()];
  changed(tabId);
}

// ---------- webRequest listeners (registered synchronously for MV3) ----------

api.webRequest.onBeforeRequest.addListener(whenReady((d) => {
  if (d.tabId < 0) return;
  if (d.type === "main_frame") return onNavigate(d.tabId, d.url);
  // A followed redirect re-enters here with the same requestId. The page still sees one call,
  // so the hop stays on the original entry (recorded in onBeforeRedirect) instead of a new row.
  if (inflight.has(d.requestId)) return;
  if (settings.paused || !METHODS.has(d.method.toUpperCase())) return;

  const st = store(d.tabId);
  if (!st.pages[st.pageId]) st.pages[st.pageId] = st.pageUrl;
  const e = {
    id: ++seq,
    n: ++st.n,
    requestId: d.requestId,
    tabId: d.tabId,
    pageId: st.pageId,
    method: d.method.toUpperCase(),
    url: d.url,
    status: null,
    statusText: "",
    httpVersion: "",
    state: "pending",
    error: null,
    startTs: d.timeStamp,
    durationMs: null,
    ip: null,
    fromCache: false,
    mime: null,
    encoding: null,
    redirects: [],   // [{ status, from, to }] hops the browser followed
    finalUrl: null,
    reqHeaders: [],
    resHeaders: [],
    reqBody: decodeBody(d.requestBody),
    resBody: null,
    resSize: null,
    bodyTruncated: false,
    bodySkipped: false,
    bodyAttached: false
  };
  takeQueued(st, e);
  st.entries.push(e);
  if (st.entries.length > MAX_ENTRIES) st.entries.splice(0, st.entries.length - MAX_ENTRIES);
  inflight.set(d.requestId, e);
  changed(d.tabId);
}), FILTER, ["requestBody"]);

api.webRequest.onBeforeSendHeaders.addListener(whenReady((d) => {
  const e = inflight.get(d.requestId);
  // Keep the headers of the call the page made, not those of later redirect hops.
  if (e && !e.reqHeaders.length) e.reqHeaders = (d.requestHeaders || []).map((h) => ({ name: h.name, value: h.value ?? "" }));
}), XHR_ONLY, ["requestHeaders", ...EXTRA]);

api.webRequest.onHeadersReceived.addListener(whenReady((d) => {
  const e = inflight.get(d.requestId);
  if (!e) return;
  e.status = d.statusCode;
  Object.assign(e, parseStatusLine(d.statusLine));
  e.resHeaders = (d.responseHeaders || []).map((h) => ({ name: h.name, value: h.value ?? "" }));
  const type = headerValue(e.resHeaders, "content-type");
  e.mime = type ? type.split(";")[0].trim() : null;
  e.encoding = headerValue(e.resHeaders, "content-encoding") || "";
}), XHR_ONLY, ["responseHeaders", ...EXTRA]);

// Laravel/Inertia and many APIs answer a write with 303 -> GET. XHR/fetch follow it
// transparently, so the hop is recorded and the entry ends with the final status and body.
api.webRequest.onBeforeRedirect.addListener(whenReady((d) => {
  const e = inflight.get(d.requestId);
  if (!e) return;
  e.redirects.push({ status: d.statusCode, from: e.finalUrl || e.url, to: d.redirectUrl });
  e.finalUrl = d.redirectUrl;
  e.resSize = null;
}), XHR_ONLY);

function finish(d, error) {
  const e = inflight.get(d.requestId);
  if (!e) return;
  inflight.delete(d.requestId);
  e.durationMs = Math.max(0, Math.round(d.timeStamp - e.startTs));
  e.ip = d.ip || null;
  e.fromCache = !!d.fromCache;
  if (error) {
    e.state = "error";
    e.error = error;
    e.status = 0;
  } else {
    e.state = "done";
    e.status = d.statusCode;
    if (d.statusLine) Object.assign(e, parseStatusLine(d.statusLine));
  }
  if (e.resSize == null) {
    const len = headerValue(e.resHeaders, "content-length");
    e.resSize = len != null && len !== "" ? Number(len) : null;
  }
  changed(e.tabId);
}

api.webRequest.onCompleted.addListener(whenReady((d) => finish(d, null)), XHR_ONLY);
api.webRequest.onErrorOccurred.addListener(whenReady((d) => finish(d, d.error || "Request failed")), XHR_ONLY);

api.tabs.onUpdated.addListener(whenReady((tabId, info) => {
  // SPA route changes update the URL without a main_frame request.
  if (info.url && tabs.has(tabId)) {
    const st = tabs.get(tabId);
    st.pageUrl = info.url;
    changed(tabId);
  }
}));

api.tabs.onRemoved.addListener(whenReady((tabId) => {
  tabs.delete(tabId);
  for (const [k, v] of inflight) if (v.tabId === tabId) inflight.delete(k);
  changed(tabId);
}));

// ---------- panel messaging ----------

api.runtime.onConnect.addListener((port) => {
  if (port.name !== "meowpector-panel") return;
  ports.set(port, null);
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener(async (m) => {
    if (m && m.type === "subscribe") {
      await ready;
      ports.set(port, m.tabId);
      try { port.postMessage(snapshot(m.tabId)); } catch (_) {}
    }
  });
});

async function handle(msg, sender) {
  await ready;
  switch (msg.type) {
    case "BODY":
      if (sender.tab) onBody(sender.tab.id, msg.payload);
      return null;
    case "LIST":
      return snapshot(msg.tabId);
    case "DETAIL": {
      const st = tabs.get(msg.tabId);
      const e = st && st.entries.find((x) => x.id === msg.id);
      return e ? publicEntry(e) : null;
    }
    case "CLEAR": {
      const st = tabs.get(msg.tabId);
      if (st) {
        st.entries = []; st.n = 0; st.queue.clear();
        st.pages = { [st.pageId]: st.pageUrl };
      }
      changed(msg.tabId);
      return { ok: true };
    }
    case "SETTINGS": {
      settings = { ...settings, ...msg.patch };
      quiet(api.storage.local.set({ settings }));
      for (const t of new Set(ports.values())) if (t != null) changed(t);
      return settings;
    }
    default:
      return null;
  }
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  if (msg.type === "BODY") { handle(msg, sender); return; }
  handle(msg, sender).then(sendResponse, () => sendResponse(null));
  return true;
});
