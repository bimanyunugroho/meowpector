"use strict";

const api = globalThis.browser ?? globalThis.chrome;
const A = window.MeowAnalyzer;
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const params = new URLSearchParams(location.search);
const MODE = params.get("mode") || "popup";
document.body.dataset.mode = MODE;
let tabId = params.has("tab") ? Number(params.get("tab")) : null;

// ---------- constants ----------

const ICON = {
  copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5"/></svg>',
  check: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m3 8.5 3.2 3L13 4.5"/></svg>',
  search: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/></svg>',
  pause: '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="4" y="3" width="2.6" height="10" rx="1"/><rect x="9.4" y="3" width="2.6" height="10" rx="1"/></svg>',
  play: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M5 3.2v9.6a.6.6 0 0 0 .9.5l7.4-4.8a.6.6 0 0 0 0-1L5.9 2.7a.6.6 0 0 0-.9.5Z"/></svg>',
  popout: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3"/></svg>',
  close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m4 4 8 8M12 4l-8 8"/></svg>',
  back: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M10 3 5 8l5 5"/></svg>',
  inspect: '<svg viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="8" width="30" height="24" rx="3"/><path d="M5 15h30M11 21h12M11 26h8"/></svg>'
};

const METHODS = ["ALL", "GET", "POST", "PUT", "PATCH", "DELETE"];
const STATUS_FILTERS = [
  ["all", "All status"],
  ["2xx", "2xx Success"],
  ["3xx", "3xx Redirect"],
  ["4xx", "4xx Client error"],
  ["5xx", "5xx Server error"],
  ["failed", "Failed (no response)"],
  ["slow", "Slow (> 1 s)"],
  ["flagged", "Has findings"]
];
const SEV_LABEL = { critical: "Critical", warning: "Warning", info: "Info" };
const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
const REASON = {
  200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 206: "Partial Content",
  301: "Moved Permanently", 302: "Found", 304: "Not Modified", 307: "Temporary Redirect", 308: "Permanent Redirect",
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
  409: "Conflict", 410: "Gone", 413: "Payload Too Large", 415: "Unsupported Media Type", 422: "Unprocessable Content",
  429: "Too Many Requests", 500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway",
  503: "Service Unavailable", 504: "Gateway Timeout"
};

// ---------- state ----------

const S = {
  entries: [], pages: {}, pageUrl: "", settings: { paused: false, preserve: false },
  analysis: A.analyze([]),
  view: "requests", method: "ALL", status: "all", q: "",
  visible: [], selected: null, detail: null, detailSig: "", detailTab: "overview", reveal: false
};

const copies = new Map();
let copySeq = 0;

// ---------- utilities ----------

function send(msg) {
  return api.runtime.sendMessage({ tabId, ...msg });
}

let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 1500);
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    // DevTools panels often block the async clipboard API.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function copyButton(text, label = "Copy") {
  const key = `c${++copySeq}`;
  copies.set(key, String(text ?? ""));
  return `<button class="copy" data-copy="${key}" title="${esc(label)}" aria-label="${esc(label)}">${ICON.copy}</button>`;
}

const fmtMs = A.fmtMs;
const fmtBytes = A.fmtBytes;
const methodClass = (m) => (["GET", "POST", "PUT", "PATCH", "DELETE"].includes(m) ? `m-${m.toLowerCase()}` : "m-other");
const headerValue = (list, name) => (list || []).find((h) => h.name.toLowerCase() === name)?.value ?? null;

function statusClass(e) {
  if (e.state === "pending" || e.state === "unknown") return "pend";
  if (e.state === "error" || e.status >= 400) return "err";
  if (e.status >= 300) return "redirect";
  return "ok";
}

function statusLabel(e, long = false) {
  if (e.state === "pending") return "Pending";
  if (e.state === "unknown") return "Unknown";
  if (e.state === "error") return A.isCancelled(e) ? "Cancelled" : "Failed";
  if (!long) return String(e.status);
  return `${e.status} ${e.statusText || REASON[e.status] || ""}`.trim();
}

function fmtClock(ts, withDate = false) {
  const d = new Date(ts);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  return withDate ? `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}` : time;
}

function tzLabel() {
  const off = -new Date().getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const a = Math.abs(off);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

function tryJson(text) {
  if (text == null) return null;
  const t = String(text).trim();
  if (!t || !/^[[{]/.test(t)) return null;
  try { return JSON.stringify(JSON.parse(t), null, 2); } catch (_) { return null; }
}

function highlightJson(pretty) {
  if (pretty.length > 300000) return esc(pretty);
  const re = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(pretty))) {
    out += esc(pretty.slice(last, m.index));
    if (m[1]) out += m[2] ? `<span class="j-key">${esc(m[1])}</span>${m[2]}` : `<span class="j-str">${esc(m[1])}</span>`;
    else if (m[3]) out += `<span class="j-lit">${m[3]}</span>`;
    else out += `<span class="j-num">${m[4]}</span>`;
    last = re.lastIndex;
  }
  return out + esc(pretty.slice(last));
}

function codeBlock(text) {
  const pretty = tryJson(text);
  return pretty ? `<pre class="code">${highlightJson(pretty)}</pre>` : `<pre class="code">${esc(text)}</pre>`;
}

const mask = (v) => (v.length > 16 ? `${v.slice(0, 8)}••••••${v.slice(-4)}` : "••••••");

// ---------- cURL / bug report ----------

// redact: hide secrets and drop browser-generated noise, for reports shared with others.
function toCurl(e, { redact = false } = {}) {
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const lines = [`curl ${q(e.url)}`];
  if (e.method !== "GET") lines.push(`  -X ${e.method}`);
  let compressed = false;
  for (const h of e.reqHeaders || []) {
    const name = h.name.toLowerCase();
    if (name.startsWith(":") || ["host", "content-length", "connection"].includes(name)) continue;
    if (name === "accept-encoding") { compressed = true; continue; }
    if (redact && (/^sec-/.test(name) || ["user-agent", "accept-language", "referer"].includes(name))) continue;
    const value = redact && SENSITIVE_HEADER.test(name) ? "<redacted>" : h.value;
    lines.push(`  -H ${q(`${h.name}: ${value}`)}`);
  }
  if (e.reqBody) lines.push(`  --data-raw ${q(e.reqBody)}`);
  if (compressed) lines.push("  --compressed");
  return lines.join(" \\\n");
}

function bugReport(e, findings) {
  const u = A.parseUrl(e.url);
  const status = statusLabel(e, true) + (e.error ? ` (${e.error})` : "");
  const pageUrl = S.pages[e.pageId] || S.pageUrl || "-";
  const body = e.resBody ? (tryJson(e.resBody) || e.resBody) : null;
  const lines = [
    `## [API] ${e.method} ${u.path} → ${status}`,
    "",
    "**Lingkungan**",
    `- Halaman: ${pageUrl}`,
    `- Endpoint: \`${e.method} ${e.url}\``,
    `- Status: ${status}`,
    `- Durasi: ${fmtMs(e.durationMs)}`,
    `- Ukuran response: ${fmtBytes(e.size ?? e.resSize)}`,
    `- Waktu: ${fmtClock(e.startTs, true)} (${tzLabel()})`,
    `- Browser: ${navigator.userAgent}`,
    "",
    "**Langkah reproduksi**",
    `1. Buka ${pageUrl}`,
    "2. <aksi yang memicu request>",
    "",
    "**Hasil yang diharapkan**",
    "<tuliskan hasil yang diharapkan>",
    "",
    "**Hasil aktual**",
    e.state === "error" ? `Request gagal tanpa response: ${e.error}.` : `Server merespons ${status} dalam ${fmtMs(e.durationMs)}.`
  ];
  if (findings.length) {
    lines.push("", "**Temuan Meowpector**");
    for (const f of findings) lines.push(`- [${SEV_LABEL[f.severity]}] ${f.title}: ${f.detail}`);
  }
  lines.push("", "**Request** (token disamarkan)", "```bash", toCurl(e, { redact: true }), "```");
  if (body) {
    const cut = body.length > 2000;
    lines.push("", `**Response**${cut ? " (2.000 karakter pertama)" : ""}`, "```", cut ? body.slice(0, 2000) : body, "```");
  }
  return lines.join("\n");
}

// ---------- filtering ----------

function compileQuery(q) {
  return q.trim().toLowerCase().split(/\s+/).filter(Boolean)
    .map((t) => (t.length > 1 && t.startsWith("-") ? { neg: true, t: t.slice(1) } : { neg: false, t }));
}

const STATUS_TEST = {
  all: () => true,
  "2xx": (e) => e.status >= 200 && e.status < 300,
  "3xx": (e) => e.status >= 300 && e.status < 400,
  "4xx": (e) => e.status >= 400 && e.status < 500,
  "5xx": (e) => e.status >= 500,
  failed: (e) => e.state === "error",
  slow: (e) => e.durationMs > A.LIMITS.slow,
  flagged: (e) => S.analysis.byEntry.has(e.id)
};

function filtered() {
  const terms = compileQuery(S.q);
  const test = STATUS_TEST[S.status];
  // Newest first.
  return S.entries.filter((e) => {
    if (S.method !== "ALL" && e.method !== S.method) return false;
    if (!test(e)) return false;
    if (!terms.length) return true;
    const hay = `${e.method} ${e.status ?? ""} ${e.url}`.toLowerCase();
    return terms.every(({ neg, t }) => hay.includes(t) !== neg);
  }).reverse();
}

// ---------- rendering: chrome ----------

function renderChrome() {
  $$(".views button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === S.view)));
  $("#vRequests").hidden = S.view !== "requests";
  $("#vInsights").hidden = S.view !== "insights";

  const { stats, counts } = S.analysis;
  $("#tReq").textContent = stats.total || "";
  const issues = counts.critical + counts.warning;
  const tIns = $("#tIns");
  tIns.textContent = issues || "";
  tIns.className = `tally ${counts.critical ? "critical" : counts.warning ? "warning" : ""}`;

  const page = $("#pageUrl");
  page.textContent = S.pageUrl;
  page.title = S.pageUrl;

  $("#preserve").checked = !!S.settings.preserve;
  const paused = !!S.settings.paused;
  const pause = $("#btnPause");
  pause.classList.toggle("paused", paused);
  pause.innerHTML = paused ? `${ICON.play}Resume` : `${ICON.pause}Pause`;
  pause.title = paused ? "Resume capturing requests" : "Stop capturing new requests";

  const rec = $("#recState");
  rec.classList.toggle("paused", paused);
  rec.innerHTML = `<span class="rec-dot"></span>${paused ? "Paused" : "Recording"}`;

  const parts = [`${stats.total} requests`];
  if (stats.pending) parts.push(`${stats.pending} pending`);
  if (stats.failed) parts.push(`${stats.failed} failed`);
  parts.push(`${fmtBytes(stats.bytes)} received`);
  $("#sbStats").textContent = parts.join(", ");
}

// ---------- rendering: list ----------

function rowHtml(e) {
  const u = A.parseUrl(e.url);
  const pageHost = A.parseUrl(S.pageUrl).host;
  const findings = S.analysis.byEntry.get(e.id);
  const flag = findings ? `<span class="flag ${findings[0].severity}" title="${esc(findings.map((f) => f.title).join(", "))}"></span>` : "";
  const st = statusClass(e);
  const status = e.state === "pending" ? '<span class="spinner" aria-label="Pending"></span>'
    : e.state === "unknown" ? '<span title="Selesai saat ekstensi restart, status tidak tercatat">—</span>'
    : e.state === "error" ? (A.isCancelled(e) ? "(cancel)" : "(failed)") : e.status;
  const time = e.state === "pending" ? "" : fmtMs(e.durationMs);
  const via = e.redirected ? ` title="Lewat redirect ${e.redirected}"` : "";
  return `<div class="row${e.id === S.selected ? " sel" : ""}${st === "err" ? " failed" : ""}" data-id="${e.id}" role="row">
    <span><span class="m ${methodClass(e.method)}">${esc(e.method === "DELETE" ? "DEL" : e.method)}</span></span>
    <span class="path" title="${esc(e.url)}"><span class="path-text">${u.host && u.host !== pageHost ? `<span class="host">${esc(u.host)}</span>` : ""}<span class="path-main">${esc(u.path)}</span><span class="qs">${esc(u.search)}</span></span>${flag}</span>
    <span class="st ${st}"${via}>${status}</span>
    <span class="tm ${e.state === "done" ? A.speed(e.durationMs) : "none"}">${time}</span>
    <span class="sz">${e.size != null ? fmtBytes(e.size) : ""}</span>
  </div>`;
}

function renderList() {
  const rows = $("#rows");
  S.visible = filtered();
  if (!S.entries.length) {
    const restricted = /^(chrome|edge|about|chrome-extension|moz-extension|view-source):|chromewebstore\.google\.com|addons\.mozilla\.org/.test(S.pageUrl);
    rows.innerHTML = restricted
      ? `<div class="empty">${ICON.inspect}<h3>Halaman ini tidak bisa diinspeksi</h3><p>Browser memblokir ekstensi di halaman internal dan web store. Buka situs atau aplikasi yang ingin dites.</p></div>`
      : `<div class="empty">${ICON.inspect}<h3>Belum ada request</h3><p>Request XHR dan Fetch akan muncul di sini saat halaman memanggil API. Reload untuk menangkap request saat halaman dimuat.</p><button class="btn" data-act="reload">Reload page</button></div>`;
    $(".empty svg", rows)?.classList.add("glyph");
    return;
  }
  if (!S.visible.length) {
    rows.innerHTML = `<div class="empty"><h3>Tidak ada yang cocok</h3><p>${S.entries.length} request tersembunyi oleh filter saat ini.</p><button class="btn" data-act="reset-filters">Reset filters</button></div>`;
    return;
  }
  const top = rows.scrollTop;
  let html = "";
  let lastPage = null;
  const multiPage = new Set(S.visible.map((e) => e.pageId)).size > 1;
  for (const e of S.visible) {
    if (multiPage && e.pageId !== lastPage) {
      html += `<div class="nav-divider">Navigated to <code>${esc(S.pages[e.pageId] || "")}</code></div>`;
      lastPage = e.pageId;
    }
    html += rowHtml(e);
  }
  rows.innerHTML = html;
  rows.scrollTop = top;
}

function renderMethodChips() {
  $("#methods").innerHTML = METHODS.map((m) =>
    `<button data-method="${m}" aria-pressed="${S.method === m}">${m === "ALL" ? "All" : m === "DELETE" ? "DEL" : m}</button>`).join("");
}

// ---------- rendering: detail ----------

function sigOf(e) {
  return e ? `${e.state}|${e.status}|${e.size}|${e.durationMs}` : "";
}

function findingHtml(f, withEndpoint = false) {
  return `<div class="finding ${f.severity}">
    <div class="f-title"><span class="sev ${f.severity}">${SEV_LABEL[f.severity]}</span>${esc(f.title)}</div>
    ${withEndpoint ? `<p class="mono">${esc(f.label)}</p>` : ""}
    <p>${esc(f.detail)}</p>
    <p class="fix"><b>Rekomendasi:</b> ${esc(f.fix)}</p>
  </div>`;
}

function headersTable(list) {
  if (!list || !list.length) return `<div class="muted">Tidak ada header yang tercatat.</div>`;
  const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name));
  return `<table class="headers"><tbody>${sorted.map((h) => {
    const hidden = SENSITIVE_HEADER.test(h.name) && !S.reveal;
    const val = hidden ? `<span class="masked">${esc(mask(h.value))}</span>` : esc(h.value);
    return `<tr><td class="hn">${esc(h.name)}</td><td class="hv">${val}</td><td class="hc">${copyButton(h.value, `Copy ${h.name}`)}</td></tr>`;
  }).join("")}</tbody></table>`;
}

function tabOverview(e, findings) {
  const u = A.parseUrl(e.url);
  const pageUrl = S.pages[e.pageId] || S.pageUrl;
  const rows = [
    ["Request URL", `<span class="v">${esc(e.url)}</span><span class="c">${copyButton(e.url, "Copy URL")}</span>`],
    ["Method", esc(e.method)],
    ["Status", esc(statusLabel(e, true)) + (e.error ? ` <span class="muted">${esc(e.error)}</span>` : "")],
    ...(e.redirects && e.redirects.length
      ? [["Redirects", e.redirects.map((r) => `${r.status} ${esc(REASON[r.status] || "")} → ${esc(r.to)}`).join("<br>")]]
      : []),
    ["Duration", esc(fmtMs(e.durationMs))],
    ["Response size", esc(fmtBytes(e.size ?? e.resSize))],
    ["Content type", esc(e.mime || "—")],
    ["Encoding", esc(e.encoding || (e.state === "done" ? "none" : "—"))],
    ["Remote address", esc(e.ip || "—")],
    ["Protocol", esc(e.httpVersion || "—")],
    ["Started", esc(`${fmtClock(e.startTs, true)} (${tzLabel()})`)],
    ["Origin", esc(u.origin || "—")],
    ["Page", esc(pageUrl || "—")]
  ];
  const kv = rows.map(([k, v]) => `<div><span class="k">${k}</span>${v.includes('class="v"') ? v : `<span class="v">${v}</span><span class="c"></span>`}</div>`).join("");

  let analysis;
  if (e.state === "pending") analysis = `<div class="muted">Menunggu response…</div>`;
  else if (e.state === "unknown") analysis = `<div class="muted">Status tidak tercatat karena ekstensi restart saat request berjalan. Tidak dihitung sebagai error.</div>`;
  else if (findings.length) analysis = findings.map((f) => findingHtml(f)).join("");
  else analysis = `<div class="clean">${ICON.check.replace("<svg", '<svg width="14" height="14"')} Tidak ada masalah terdeteksi untuk request ini.</div>`;

  return `<div class="block"><div class="block-head"><h4>Analysis</h4></div>${analysis}</div>
    <div class="block"><div class="block-head"><h4>General</h4></div><div class="kv">${kv}</div></div>`;
}

function tabHeaders(e) {
  const toggle = `<button class="subtle-btn" data-act="reveal">${S.reveal ? "Hide sensitive values" : "Show sensitive values"}</button>`;
  return `<div class="block"><div class="block-head"><h4>Response headers</h4><span class="meta">${(e.resHeaders || []).length}</span><span class="spacer"></span>${toggle}</div>${headersTable(e.resHeaders)}</div>
    <div class="block"><div class="block-head"><h4>Request headers</h4><span class="meta">${(e.reqHeaders || []).length}</span></div>${headersTable(e.reqHeaders)}</div>`;
}

function tabPayload(e) {
  let query = [];
  try { query = [...new URL(e.url).searchParams]; } catch (_) {}
  const parts = [];
  if (query.length) {
    parts.push(`<div class="block"><div class="block-head"><h4>Query parameters</h4><span class="meta">${query.length}</span></div>
      <table class="params"><tbody>${query.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</tbody></table></div>`);
  }
  const fieldTable = (rows) => `<table class="params"><tbody>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</tbody></table>`;
  if (e.reqForm && e.reqForm.length) {
    const asText = e.reqForm.map(([k, v]) => `${k}: ${v}`).join("\n");
    parts.push(`<div class="block"><div class="block-head"><h4>Form data</h4><span class="meta">multipart/form-data, ${e.reqForm.length} field</span><span class="spacer"></span>${copyButton(asText, "Copy form data")}</div>
      ${fieldTable(e.reqForm)}
      ${e.reqBody ? `<details class="raw"><summary>Raw multipart</summary>${codeBlock(e.reqBody)}</details>` : ""}</div>`);
  } else if (e.reqBody) {
    const type = headerValue(e.reqHeaders, "content-type") || "";
    let form = "";
    if (/x-www-form-urlencoded/.test(type)) {
      const fields = [...new URLSearchParams(e.reqBody)];
      form = `<table class="params" style="margin-bottom:10px"><tbody>${fields.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</tbody></table>`;
    }
    parts.push(`<div class="block"><div class="block-head"><h4>Request body</h4><span class="meta">${esc(type.split(";")[0])}</span><span class="spacer"></span>${copyButton(tryJson(e.reqBody) || e.reqBody, "Copy request body")}</div>${form}${codeBlock(e.reqBody)}</div>`);
  }
  return parts.length ? parts.join("") : `<div class="muted">Request ini tidak mengirim query parameter maupun body.</div>`;
}

function tabResponse(e) {
  if (e.state === "pending") return `<div class="muted">Menunggu response…</div>`;
  if (e.state === "unknown") return `<div class="muted">Request ini selesai saat ekstensi sedang restart, jadi status dan body-nya tidak tercatat. Ulangi aksinya untuk menangkap ulang.</div>`;
  if (e.state === "error") return `<div class="muted">Tidak ada response. Request berhenti dengan error <code>${esc(e.error)}</code>.</div>`;
  if (e.resBody == null || e.resBody === "") {
    const why = e.bodySkipped
      ? "Body tidak dibaca karena berupa stream atau file biner (event-stream, gambar, dokumen)."
      : e.status === 204 || e.status === 304 ? "Status ini memang tidak membawa body."
      : "Body tidak tersedia. Biasanya karena request dibuat sebelum halaman di-reload setelah ekstensi dipasang, atau berasal dari Web Worker.";
    return `<div class="muted">${why}</div>`;
  }
  const hop = e.redirects && e.redirects.length ? e.redirects[e.redirects.length - 1] : null;
  const via = hop ? `<div class="muted" style="margin-bottom:8px">Diterima dari <code>${esc(e.finalUrl)}</code> setelah redirect ${hop.status}.</div>` : "";
  return `${via}<div class="block"><div class="block-head"><h4>Body</h4><span class="meta">${esc(e.mime || "")}  ${esc(fmtBytes(e.resSize))}</span><span class="spacer"></span>${copyButton(tryJson(e.resBody) || e.resBody, "Copy response body")}</div>
    ${codeBlock(e.resBody)}
    ${e.bodyTruncated ? `<div class="note">Body dipotong agar panel tetap ringan. Gunakan Copy cURL untuk mengambil response lengkap.</div>` : ""}</div>`;
}

function renderDetail() {
  const pane = $("#detail");
  $("#split").classList.toggle("has-detail", S.selected != null);
  copies.clear();

  if (S.selected == null) {
    pane.innerHTML = `<div class="empty">${ICON.inspect}<h3>Pilih request</h3><p>Klik baris di sebelah kiri untuk melihat header, payload, dan response. Gunakan ↑ ↓ untuk berpindah.</p></div>`;
    $(".empty svg", pane)?.classList.add("glyph");
    return;
  }
  const e = S.detail;
  if (!e) { pane.innerHTML = ""; return; }

  const findings = S.analysis.byEntry.get(e.id) || [];
  const u = A.parseUrl(e.url);
  const tabs = [["overview", "Overview"], ["headers", "Headers"], ["payload", "Payload"], ["response", "Response"]];
  const dot = findings.length ? `<span class="dot ${findings[0].severity}"></span>` : "";
  const content = { overview: tabOverview, headers: tabHeaders, payload: tabPayload, response: tabResponse }[S.detailTab](e, findings);
  const canReport = e.state !== "pending" && e.state !== "unknown";

  pane.innerHTML = `
    <div class="d-head">
      <div class="d-title">
        <button class="icon-btn back" data-act="close" aria-label="Back to list">${ICON.back}</button>
        <span class="m ${methodClass(e.method)}">${esc(e.method === "DELETE" ? "DEL" : e.method)}</span>
        <div class="d-url" title="${esc(e.url)}">${esc(u.path + u.search)}</div>
        <button class="icon-btn close" data-act="close" aria-label="Close detail">${ICON.close}</button>
      </div>
      <div class="d-meta">
        <span class="pill ${statusClass(e)}">${esc(statusLabel(e, true))}</span>
        <span>${esc(fmtMs(e.durationMs))}</span>
        <span>${esc(fmtBytes(e.size ?? e.resSize))}</span>
        <span>${esc(fmtClock(e.startTs))}</span>
        <span class="spacer"></span>
        <div class="d-actions">
          <button class="btn sm" data-act="curl">${ICON.copy}Copy cURL</button>
          <button class="btn sm" data-act="report" ${canReport ? "" : "disabled"} title="Markdown siap tempel ke Jira, GitHub, atau Linear. Token disamarkan.">${ICON.copy}Copy bug report</button>
        </div>
      </div>
    </div>
    <div class="d-tabs" role="tablist">${tabs.map(([k, label]) =>
      `<button role="tab" data-dtab="${k}" aria-selected="${S.detailTab === k}">${label}${k === "overview" ? dot : ""}</button>`).join("")}</div>
    <div class="d-body">${content}</div>`;
}

// ---------- rendering: insights ----------

function renderInsights() {
  const { stats, findings, endpoints, counts } = S.analysis;
  const pane = $("#vInsights");
  if (!stats.total) {
    pane.innerHTML = `<div class="empty">${ICON.inspect}<h3>Belum ada data</h3><p>Insights muncul setelah halaman melakukan request API.</p></div>`;
    $(".empty svg", pane)?.classList.add("glyph");
    return;
  }
  const rate = `${(stats.errorRate * 100).toFixed(stats.errorRate && stats.errorRate < 0.1 ? 1 : 0)}%`;
  const kpis = [
    [stats.total, "Requests", false],
    [`${stats.failed} (${rate})`, "Failed", stats.failed > 0],
    [fmtMs(stats.p50), "Median (p50)", stats.p50 > A.LIMITS.slow],
    [fmtMs(stats.p95), "p95 latency", stats.p95 > A.LIMITS.slow],
    [fmtBytes(stats.bytes), "Data received", false]
  ].map(([v, l, bad]) => `<div class="kpi"><div class="val${bad ? " bad" : ""}">${esc(v)}</div><div class="lbl">${l}</div></div>`).join("");

  const summaryLine = [counts.critical && `${counts.critical} critical`, counts.warning && `${counts.warning} warning`, counts.info && `${counts.info} info`]
    .filter(Boolean).join(", ");
  const findingList = findings.length
    ? findings.map((f, i) => `<details class="ins-finding"${i === 0 && f.severity === "critical" ? " open" : ""}>
        <summary><span class="sev ${f.severity}">${SEV_LABEL[f.severity]}</span>
          <span><span class="t">${esc(f.title)}</span><span class="ep" title="${esc(f.host + f.label)}">${esc(f.label)}${f.host ? `  (${esc(f.host)})` : ""}</span></span>
          <span class="n">${f.count}×</span></summary>
        <div class="body"><p>${esc(f.detail)}</p><p class="fix"><b>Rekomendasi:</b> ${esc(f.fix)}</p>
          <button class="subtle-btn" data-goto="${f.entryIds[f.entryIds.length - 1]}">Lihat request terakhir</button></div>
      </details>`).join("")
    : `<div class="panel-body"><div class="clean">Tidak ada masalah terdeteksi pada ${stats.total} request.</div></div>`;

  const epRows = endpoints.slice(0, 20).map((ep) => `<tr data-goto="${ep.lastId}">
      <td><div class="ep-name"><span class="m ${methodClass(ep.method)}">${esc(ep.method === "DELETE" ? "DEL" : ep.method)}</span><code title="${esc(ep.host + ep.path)}">${esc(ep.path)}</code></div></td>
      <td>${ep.calls}</td>
      <td class="${ep.errors ? "bad" : ""}">${ep.errors}</td>
      <td class="${A.speed(ep.p50)}">${fmtMs(ep.p50)}</td>
      <td class="${A.speed(ep.p95)}">${fmtMs(ep.p95)}</td>
      <td>${fmtBytes(ep.avgSize)}</td></tr>`).join("");

  pane.innerHTML = `
    <div class="kpis">${kpis}</div>
    <div class="ins-grid">
      <section class="panel"><h3>Findings <span class="meta">${summaryLine || "none"}</span></h3>${findingList}</section>
      <section class="panel"><h3>Endpoints <span class="meta">${endpoints.length} unique, ID disatukan jadi :id</span></h3>
        <table class="eps"><thead><tr><th>Endpoint</th><th>Calls</th><th>Errors</th><th>p50</th><th>p95</th><th>Avg size</th></tr></thead>
        <tbody>${epRows}</tbody></table></section>
    </div>`;
}

// ---------- data flow ----------

function render() {
  renderChrome();
  if (S.view === "requests") { renderList(); renderDetail(); }
  else renderInsights();
}

function applySnapshot(m) {
  if (!m) return;
  S.entries = m.entries || [];
  S.pages = m.pages || {};
  if (m.pageUrl) S.pageUrl = m.pageUrl;
  if (m.settings) S.settings = m.settings;
  S.analysis = A.analyze(S.entries, { pageUrl: S.pageUrl });

  if (S.selected != null) {
    const cur = S.entries.find((e) => e.id === S.selected);
    if (!cur) { S.selected = null; S.detail = null; }
    else if (sigOf(cur) !== S.detailSig) { loadDetail(S.selected); }
  }
  renderChrome();
  if (S.view === "requests") renderList();
  else renderInsights();
  if (S.selected == null && S.view === "requests") renderDetail();
}

async function loadDetail(id) {
  const e = await send({ type: "DETAIL", id });
  if (S.selected !== id) return;
  if (!e) { S.selected = null; S.detail = null; }
  else {
    S.detail = { ...e, size: e.resSize };
    S.detailSig = sigOf(S.entries.find((x) => x.id === id));
  }
  renderDetail();
}

function select(id, { scroll = false } = {}) {
  if (S.selected !== id) S.detail = null;
  S.selected = id;
  $$(".row.sel").forEach((r) => r.classList.remove("sel"));
  const row = $(`.row[data-id="${id}"]`);
  if (row) {
    row.classList.add("sel");
    if (scroll) row.scrollIntoView({ block: "nearest" });
  }
  renderDetail();
  loadDetail(id);
}

function closeDetail() {
  S.selected = null;
  S.detail = null;
  $$(".row.sel").forEach((r) => r.classList.remove("sel"));
  renderDetail();
}

function move(delta) {
  if (!S.visible.length) return;
  const i = S.visible.findIndex((e) => e.id === S.selected);
  const next = i < 0 ? (delta > 0 ? 0 : S.visible.length - 1) : Math.min(S.visible.length - 1, Math.max(0, i + delta));
  select(S.visible[next].id, { scroll: true });
}

// ---------- events ----------

document.addEventListener("click", async (ev) => {
  const t = ev.target;

  const copyEl = t.closest("[data-copy]");
  if (copyEl) {
    const ok = await writeClipboard(copies.get(copyEl.dataset.copy) ?? "");
    copyEl.classList.add("done");
    copyEl.innerHTML = ok ? ICON.check : ICON.copy;
    setTimeout(() => { copyEl.classList.remove("done"); copyEl.innerHTML = ICON.copy; }, 1200);
    toast(ok ? "Disalin ke clipboard" : "Gagal menyalin");
    return;
  }

  const row = t.closest(".row[data-id]");
  if (row) return select(Number(row.dataset.id));

  const go = t.closest("[data-goto]");
  if (go) {
    S.view = "requests";
    S.method = "ALL"; S.status = "all"; S.q = "";
    $("#q").value = ""; $("#statusFilter").value = "all";
    renderMethodChips();
    renderChrome(); renderList();
    S.detailTab = "overview";
    return select(Number(go.dataset.goto), { scroll: true });
  }

  const chip = t.closest("[data-method]");
  if (chip) { S.method = chip.dataset.method; renderMethodChips(); return renderList(); }

  const view = t.closest(".views [data-view]");
  if (view) { S.view = view.dataset.view; return render(); }

  const dtab = t.closest("[data-dtab]");
  if (dtab) { S.detailTab = dtab.dataset.dtab; return renderDetail(); }

  const act = t.closest("[data-act]");
  if (!act) return;
  switch (act.dataset.act) {
    case "close": closeDetail(); break;
    case "reveal": S.reveal = !S.reveal; renderDetail(); break;
    case "curl":
      if (S.detail) toast(await writeClipboard(toCurl(S.detail)) ? "cURL disalin" : "Gagal menyalin");
      break;
    case "report":
      if (S.detail) toast(await writeClipboard(bugReport(S.detail, S.analysis.byEntry.get(S.detail.id) || [])) ? "Bug report disalin (Markdown)" : "Gagal menyalin");
      break;
    case "reload": api.tabs.reload(tabId); break;
    case "reset-filters":
      S.method = "ALL"; S.status = "all"; S.q = "";
      $("#q").value = ""; $("#statusFilter").value = "all";
      renderMethodChips(); renderList();
      break;
  }
});

$("#btnClear").addEventListener("click", async () => {
  await send({ type: "CLEAR" });
  closeDetail();
  toast("Request dibersihkan");
});
$("#btnPause").addEventListener("click", () => send({ type: "SETTINGS", patch: { paused: !S.settings.paused } }));
$("#preserve").addEventListener("change", (ev) => send({ type: "SETTINGS", patch: { preserve: ev.target.checked } }));
$("#btnPopout").addEventListener("click", () => {
  api.tabs.create({ url: api.runtime.getURL(`panel.html?tab=${tabId}&mode=tab`) });
  window.close();
});
$("#q").addEventListener("input", (ev) => { S.q = ev.target.value; renderList(); });
$("#statusFilter").addEventListener("change", (ev) => { S.status = ev.target.value; renderList(); });

document.addEventListener("keydown", (ev) => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(ev.target.tagName);
  if (ev.key === "Escape") {
    if (typing) { ev.target.blur(); return; }
    if (S.selected != null) { ev.preventDefault(); closeDetail(); }
    return;
  }
  if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.key === "/") { ev.preventDefault(); S.view = "requests"; render(); $("#q").focus(); }
  else if (S.view === "requests" && (ev.key === "ArrowDown" || ev.key === "j")) { ev.preventDefault(); move(1); }
  else if (S.view === "requests" && (ev.key === "ArrowUp" || ev.key === "k")) { ev.preventDefault(); move(-1); }
});

// ---------- init ----------

async function init() {
  $(".search-icon").innerHTML = ICON.search;
  $("#btnPopout").innerHTML = ICON.popout;
  $("#statusFilter").innerHTML = STATUS_FILTERS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  renderMethodChips();

  if (tabId == null) {
    const [active] = await api.tabs.query({ active: true, currentWindow: true });
    tabId = active ? active.id : null;
  }
  if (tabId == null) return render();

  try {
    const tab = await api.tabs.get(tabId);
    S.pageUrl = tab.url || "";
  } catch (_) {}

  const port = api.runtime.connect({ name: "meowpector-panel" });
  port.onMessage.addListener((m) => { if (m.type === "update" && m.tabId === tabId) applySnapshot(m); });
  port.postMessage({ type: "subscribe", tabId });

  render();
  applySnapshot(await send({ type: "LIST" }));
}

init();
