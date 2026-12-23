// Meowpector panel core: shared state, messaging, chrome (topbar, nav, cards) and events.
// Loaded first. Views live in panel-list.js, panel-pages.js and panel-report.js and attach to MP.
(function (root) {
  "use strict";

  const api = root.browser ?? root.chrome;
  const A = root.MeowAnalyzer;
  const MP = (root.MP = {});

  const S = (MP.state = {
    tabId: null,
    mode: "popup",
    data: null,          // last snapshot from background
    analysis: null,      // analyze() output for data
    view: "network",
    statusFilter: "all", // all | err | slow | pend
    method: "all",
    q: "",
    listMode: "list",    // list | timeline
    selId: null,
    detailTab: "overview",
    reveal: false,
    level: "all",
    onlyRelated: false,
    consoleQ: "",
    consoleSel: null,
    detail: null,
    detailKey: null,
    copyBag: [],
    report: { entryId: null, req: true, res: true, con: true, fnd: true, shot: null, shotFor: null, shotErr: "" },
    port: null
  });

  // ---------- helpers ----------

  const $ = (sel, scope = document) => scope.querySelector(sel);
  const $$ = (sel, scope = document) => Array.from(scope.querySelectorAll(sel));
  MP.$ = $;
  MP.$$ = $$;

  MP.esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const ICONS = {
    network: '<circle cx="8" cy="8" r="5.8"/><path d="M2.2 8h11.6M8 2.2c1.9 2 1.9 9.6 0 11.6M8 2.2c-1.9 2-1.9 9.6 0 11.6"/>',
    console: '<path d="M3 4.5 7 8l-4 3.5M8.5 12H13"/>',
    insights: '<path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5"/>',
    report: '<path d="M4 2.5h5.5L12 5v8.5H4z"/><path d="M9.5 2.5V5H12M6 8h4M6 10.5h4"/>',
    search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/>',
    pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
    play: '<path d="M5 3.5 12 8l-7 4.5z"/>',
    trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>',
    popout: '<path d="M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5"/>',
    copy: '<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5"/><path d="M3.5 10.5v-7a1 1 0 0 1 1-1h7"/>',
    check: '<path d="m3 8.5 3 3 7-7"/>',
    close: '<path d="m4 4 8 8M12 4l-8 8"/>',
    back: '<path d="M10 3 5 8l5 5"/>',
    download: '<path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10"/>',
    camera: '<path d="M2.5 5h2.5l1.2-1.8h3.6L11 5h2.5v8h-11z"/><circle cx="8" cy="8.5" r="2.2"/>',
    eye: '<path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="2"/>',
    eyeOff: '<path d="M2.5 2.5l11 11M6.2 4A5.7 5.7 0 0 1 8 3.8c4 0 6.2 4.2 6.2 4.2a10 10 0 0 1-1.7 2.2M4.4 5.3A9.6 9.6 0 0 0 1.8 8S4 12.2 8 12.2c1 0 1.9-.3 2.7-.7"/>',
    reload: '<path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5V5h-2.5"/>',
    cat: '<path d="M4 9 5 4.5 7.5 6.5h1L11 4.5 12 9c.6 1.1.8 2.1.8 3 0 2.1-1.7 3.2-3.8 3.2H7c-2.1 0-3.8-1.1-3.8-3.2 0-.9.2-1.9.8-3z"/><path d="M6.5 10.5h.01M9.5 10.5h.01"/>',
    arrow: '<path d="M3 8h10M9 4l4 4-4 4"/>',
    alert: '<path d="M8 2.5 14 13H2z"/><path d="M8 6.5v3M8 11.2v.1"/>',
    ok: '<circle cx="8" cy="8" r="5.8"/><path d="m5.5 8.2 1.8 1.8 3.2-3.4"/>'
  };
  MP.icon = (name) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

  MP.copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const t = document.createElement("textarea");
      t.value = text;
      t.style.position = "fixed";
      t.style.opacity = "0";
      document.body.appendChild(t);
      t.select();
      let ok = false;
      try { ok = document.execCommand("copy"); } catch (_e) { ok = false; }
      t.remove();
      return ok;
    }
  };

  let toastTimer = null;
  MP.toast = (msg) => {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 1600);
  };

  MP.send = (msg) => Promise.resolve(api.runtime.sendMessage(msg)).then((r) => r, () => null);

  // Copy values are stored per render and referenced by index from data-copy.
  MP.copyBtn = (value, label = "Salin") => {
    const i = S.copyBag.push(String(value ?? "")) - 1;
    return `<button class="copy" data-act="copy" data-copy="${i}" title="${MP.esc(label)}" aria-label="${MP.esc(label)}">${MP.icon("copy")}</button>`;
  };

  // ---------- data selectors ----------

  MP.entries = () => (S.data ? S.data.entries : []);
  MP.consoles = () => (S.data ? S.data.console : []);
  MP.selected = () => (S.selId == null ? null : MP.entries().find((e) => e.id === S.selId) || null);
  MP.findingsFor = (id) => (S.analysis && S.analysis.byEntry.get(id)) || [];

  MP.worst = (list) => {
    if (list.some((f) => f.severity === "critical")) return "critical";
    if (list.some((f) => f.severity === "warning")) return "warning";
    if (list.length) return "info";
    return null;
  };

  MP.clearSelection = () => {
    S.selId = null;
    S.detail = null;
    S.detailKey = null;
    S.report.entryId = null;
  };

  // Used by every "take me to that request" button: filters are cleared so the row is visible.
  MP.openRequest = (id) => {
    S.view = "network";
    S.statusFilter = "all";
    S.method = "all";
    S.q = "";
    $("#q").value = "";
    MP.select(id, { tab: "overview" });
  };

  // Full entry (headers and bodies) for actions that cannot work from the summary.
  MP.fullEntry = async (e) => (S.detail && S.detail.id === e.id ? S.detail : await MP.send({ type: "DETAIL", tabId: S.tabId, id: e.id }));

  // ---------- messaging with background ----------

  MP.onSnapshot = (msg) => {
    if (!msg || msg.tabId !== S.tabId) return;
    S.data = msg;
    S.analysis = A.analyze(msg.entries || [], msg.console || [], { pageUrl: msg.pageUrl });
    if (S.selId != null && !MP.entries().some((e) => e.id === S.selId)) MP.clearSelection();
    if (S.report.shot && !MP.entries().some((e) => e.id === S.report.shotFor)) S.report.shot = null;
    MP.render();
    MP.loadDetail();
  };

  // The entry whose full detail is needed: the report's pick on the report view, else the selection.
  MP.focusEntry = () => (S.view === "report" ? MP.reportEntry() : MP.selected());

  MP.loadDetail = async () => {
    const e = MP.focusEntry();
    if (!e) {
      S.detail = null;
      S.detailKey = null;
      return;
    }
    const key = [e.id, e.state, e.endTs, e.size, e.digest ? 1 : 0, e.bodyKey ? e.bodyKey.length : 0].join(":");
    if (key === S.detailKey) return;
    S.detailKey = key;
    const d = await MP.send({ type: "DETAIL", tabId: S.tabId, id: e.id });
    if (!d || !MP.focusEntry() || MP.focusEntry().id !== d.id) return;
    S.detail = d;
    if (S.view === "report") MP.renderReportPreview();
    else MP.renderDetail();
  };

  MP.select = (id, opts = {}) => {
    S.selId = id;
    S.report.entryId = id; // the bug report follows whatever request you are looking at
    S.detail = null;
    S.detailKey = null;
    if (opts.tab) S.detailTab = opts.tab;
    MP.render();
    MP.loadDetail();
  };

  function connect() {
    try {
      const port = api.runtime.connect({ name: "meowpector-panel" });
      S.port = port;
      port.onMessage.addListener(MP.onSnapshot);
      port.onDisconnect.addListener(() => {
        S.port = null;
        setTimeout(connect, 800);
      });
      port.postMessage({ type: "subscribe", tabId: S.tabId });
    } catch (_) {
      setTimeout(connect, 1200);
    }
  }

  // ---------- chrome: topbar, rail, cards, console strip ----------

  const fmtTimer = (ms) => {
    const s = Math.floor(ms / 1000);
    return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0")).join(":");
  };

  function sparkline(values, color) {
    if (values.length < 2) return "";
    const w = 84, h = 30, max = Math.max(...values, 1);
    const pts = values.map((v, i) => [(i / (values.length - 1)) * w, h - 2 - (v / max) * (h - 6)]);
    const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
    return `<svg class="spark" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path class="area" fill="${color}" d="${d} L${w},${h} L0,${h} Z"/><path class="line" stroke="${color}" d="${d}"/></svg>`;
  }
  MP.sparkline = sparkline;

  function renderCards() {
    const st = S.analysis.stats;
    const done = MP.entries().filter((e) => e.state === "done").slice(-30).map((e) => e.durationMs || 0);
    const latencyBad = st.p95 > A.LIMITS.slow;
    const cards = [
      {
        label: "Total request", val: st.total, sub: !st.total ? "Belum ada" : st.pending ? `${st.pending} masih loading` : "Udah kelar semua", cls: ""
      },
      {
        label: "Yang gagal", val: st.failed, sub: st.failed ? `${Math.round(st.errorRate * 100)}% dari yang kelar` : "Nggak ada, mantap", cls: st.failed ? "bad" : ""
      },
      {
        label: "Kecepatan (p95)", val: A.fmtMs(st.p95), sub: `Biasanya ${A.fmtMs(st.p50)}`, cls: latencyBad ? "warn" : "", spark: sparkline(done, "#34466F")
      },
      {
        label: "Error di halaman", val: st.jsErrors, sub: st.jsErrors ? "Cek menu Error" : "Bersih", cls: st.jsErrors ? "bad" : ""
      }
    ];
    $("#cards").innerHTML = cards.map((c) => `
      <div class="card">
        <span class="c-lbl">${c.label}</span>
        <span class="c-val ${c.cls}">${c.val}</span>
        ${c.spark ? c.spark : ""}
        <span class="c-sub">${MP.esc(c.sub)}</span>
      </div>`).join("");
  }

  function renderChrome() {
    const d = S.data;
    const paused = !!(d && d.settings && d.settings.paused);
    const preserve = !!(d && d.settings && d.settings.preserve);
    const st = S.analysis.stats;

    $("#status").classList.toggle("paused", paused);
    $("#recLabel").textContent = paused ? "Di-pause" : "Lagi ngerekam";
    $("#reqCount").textContent = `${st.total} request`;
    $("#preserve").checked = preserve;

    const btn = $("#btnPause");
    btn.classList.toggle("paused", paused);
    btn.innerHTML = `${MP.icon(paused ? "play" : "pause")}<span>${paused ? "Lanjut" : "Pause"}</span>`;
    btn.setAttribute("aria-pressed", paused ? "true" : "false");
    $("#btnClear").innerHTML = `${MP.icon("trash")}<span>Hapus</span>`;
    $("#btnPopout").innerHTML = MP.icon("popout");

    const c = S.analysis.counts;
    const netBadge = $('[data-badge="network"]');
    netBadge.textContent = st.failed ? String(st.failed) : "";
    netBadge.className = `badge ${st.failed ? "critical" : ""}`;
    const conBadge = $('[data-badge="console"]');
    conBadge.textContent = st.jsErrors ? String(st.jsErrors) : "";
    conBadge.className = `badge ${st.jsErrors ? "critical" : ""}`;
    const insBadge = $('[data-badge="insights"]');
    const issues = c.critical + c.warning;
    insBadge.textContent = issues ? String(issues) : "";
    insBadge.className = `badge ${c.critical ? "critical" : issues ? "warning" : ""}`;

    $$("[data-nav]").forEach((b) => {
      if (b.classList.contains("nav-item")) b.setAttribute("aria-current", b.dataset.nav === S.view ? "page" : "false");
    });
    $$(".view").forEach((v) => { v.hidden = v.dataset.view !== S.view; });

    renderVerdict();
    renderCards();
    renderConsoleStrip();
  }

  function renderVerdict() {
    const v = A.verdict(S.analysis);
    const el = $("#verdict");
    el.className = `verdict ${v.level}`;
    el.disabled = !v.top;
    el.innerHTML = `<span aria-hidden="true">${v.icon}</span><b>${v.title}</b><span class="v-text">${MP.esc(v.text)}</span>${v.top ? `<span class="v-go">Lihat ${MP.icon("arrow")}</span>` : ""}`;
  }

  function renderConsoleStrip() {
    const errs = MP.consoles().filter((c) => c.level !== "warn");
    const strip = $("#consoleStrip");
    if (!errs.length) {
      strip.innerHTML = `<span class="ico-sm" style="color:var(--ok)">${MP.icon("ok")}</span><span class="cs-msg muted">Halaman bersih, nggak ada error JavaScript.</span><span class="cs-go">Menu Error ${MP.icon("arrow")}</span>`;
      return;
    }
    const last = errs[errs.length - 1];
    strip.innerHTML = `<span class="ico-sm" style="color:var(--err)">${MP.icon("alert")}</span><span class="cs-msg">${MP.esc(last.message.split("\n")[0])}</span><span class="cs-go">${errs.length} error · Cek ${MP.icon("arrow")}</span>`;
  }

  // ---------- rendering dispatcher ----------

  MP.render = () => {
    if (!S.data || !S.analysis) return;
    S.copyBag = [];
    renderChrome();
    if (S.view === "network") MP.renderNetwork();
    if (S.view === "console") MP.renderConsole();
    if (S.view === "insights") MP.renderInsights();
    if (S.view === "report") MP.renderReport();
  };

  MP.setView = (view) => {
    if (view === "report" && S.selId != null) S.report.entryId = S.selId;
    S.view = view;
    S.detail = null;
    S.detailKey = null;
    MP.render();
    MP.loadDetail();
  };

  // ---------- events ----------

  function segButtons(container, items, current, onPick) {
    container.innerHTML = items.map((it) =>
      `<button type="button" aria-pressed="${it.value === current}" data-value="${it.value}">${MP.esc(it.label)}${it.count != null ? ` <span class="n">${it.count}</span>` : ""}</button>`
    ).join("");
    container.onclick = (ev) => {
      const b = ev.target.closest("button[data-value]");
      if (b) onPick(b.dataset.value);
    };
  }
  MP.segButtons = segButtons;

  function wire() {
    $$("[data-nav]").forEach((b) => b.addEventListener("click", () => MP.setView(b.dataset.nav)));

    $("#btnPause").addEventListener("click", async () => {
      const paused = !!(S.data && S.data.settings && S.data.settings.paused);
      await MP.send({ type: "SETTINGS", patch: { paused: !paused } });
      MP.toast(paused ? "Oke, ngerekam lagi" : "Sip, di-pause dulu");
    });
    $("#preserve").addEventListener("change", (ev) => {
      MP.send({ type: "SETTINGS", patch: { preserve: ev.target.checked } });
    });
    $("#btnClear").addEventListener("click", async () => {
      await MP.send({ type: "CLEAR", tabId: S.tabId });
      MP.clearSelection();
      S.consoleSel = null;
      S.report.shot = null;
      S.report.shotErr = "";
      MP.render();
      MP.toast("Bersih, mulai dari nol lagi");
    });
    $("#btnPopout").addEventListener("click", () => {
      api.tabs.create({ url: api.runtime.getURL(`panel.html?tab=${S.tabId}&mode=tab`) });
    });

    $("#methodSel").addEventListener("change", (ev) => { S.method = ev.target.value; MP.renderNetwork(); });
    $("#q").addEventListener("input", (ev) => { S.q = ev.target.value; MP.renderNetwork(); });
    $("#consoleQ").addEventListener("input", (ev) => { S.consoleQ = ev.target.value; MP.renderConsole(); });
    $("#onlyRelated").addEventListener("change", (ev) => { S.onlyRelated = ev.target.checked; MP.renderConsole(); });

    document.addEventListener("keydown", (ev) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName);
      if (ev.key === "/" && !typing && S.view === "network") {
        ev.preventDefault();
        $("#q").focus();
      } else if (ev.key === "Escape" && !typing && S.view === "network" && S.selId != null) {
        MP.clearSelection();
        MP.render();
      }
    });

    const list = $("#listPane");
    list.addEventListener("click", (ev) => {
      const dot = ev.target.closest("[data-cid]");
      if (dot) { MP.jumpToConsole(Number(dot.dataset.cid)); return; }
      const row = ev.target.closest("[data-id]");
      if (row) { MP.select(Number(row.dataset.id)); return; }
      if (ev.target.closest("[data-reset]")) { MP.resetFilters(); return; }
      if (ev.target.closest("[data-act='reload']")) MP.reloadPage();
    });
    list.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
      ev.preventDefault();
      const ids = MP.visibleIds();
      if (!ids.length) return;
      const i = ids.indexOf(S.selId);
      const next = ev.key === "ArrowDown" ? Math.min(ids.length - 1, i + 1) : Math.max(0, i - 1);
      MP.select(ids[i === -1 ? 0 : next]);
    });

    const detail = $("#detail");
    detail.addEventListener("click", (ev) => MP.onDetailClick(ev));

    const consoleList = $("#consoleList");
    consoleList.addEventListener("click", (ev) => {
      const go = ev.target.closest("[data-go]");
      if (go) {
        const id = Number(go.dataset.go);
        S.consoleSel = Number(ev.target.closest("[data-cid]").dataset.cid);
        MP.openRequest(id);
        return;
      }
      const row = ev.target.closest("[data-cid]");
      if (row) {
        S.consoleSel = S.consoleSel === Number(row.dataset.cid) ? null : Number(row.dataset.cid);
        MP.renderConsole();
      }
    });

    $("#verdict").addEventListener("click", () => {
      const top = S.analysis && S.analysis.findings[0];
      if (top) MP.openFinding(top);
    });

    $("#vInsights").addEventListener("click", (ev) => MP.onInsightsClick(ev));
    $("#vReport").addEventListener("click", (ev) => MP.onReportClick(ev));
    $("#vReport").addEventListener("change", (ev) => MP.onReportChange(ev));
  }

  MP.onDetailClick = (ev) => {
    const jump = ev.target.closest("[data-cid]");
    if (jump) { MP.jumpToConsole(Number(jump.dataset.cid)); return; }
    const tab = ev.target.closest("[data-dtab]");
    if (tab) { S.detailTab = tab.dataset.dtab; MP.renderDetail(); return; }
    const cp = ev.target.closest("[data-copy]");
    if (cp) {
      MP.copy(S.copyBag[Number(cp.dataset.copy)] ?? "").then((ok) => {
        cp.classList.toggle("done", ok);
        cp.innerHTML = MP.icon(ok ? "check" : "copy");
        MP.toast(ok ? "Kesalin!" : "Yah, gagal nyalin");
        setTimeout(() => { cp.classList.remove("done"); cp.innerHTML = MP.icon("copy"); }, 1200);
      });
      return;
    }
    const act = ev.target.closest("[data-act]");
    if (!act) return;
    const a = act.dataset.act;
    const e = MP.selected();
    if (a === "reveal") { S.reveal = !S.reveal; MP.renderDetail(); }
    else if (a === "close") { MP.clearSelection(); MP.render(); }
    else if (a === "copy-url" && e) MP.copy(e.url).then((ok) => MP.toast(ok ? "URL kesalin!" : "Yah, gagal nyalin"));
    else if (a === "copy-curl" && e) {
      MP.fullEntry(e).then(async (d) => {
        const ok = d && (await MP.copy(A.curl(d)));
        MP.toast(ok ? "cURL kesalin (rahasianya disensor)" : "Yah, gagal nyalin");
      });
    }
    else if (a === "to-report") MP.setView("report");
    else if (a === "go-console") MP.setView("console");
    else if (a === "reload") MP.reloadPage();
  };

  MP.reloadPage = () => {
    try { api.tabs.reload(S.tabId); } catch (_) { /* ignore */ }
  };

  MP.visibleIds = () => MP.filtered().map((e) => e.id);

  // Filtering: status chip, method, and a search where "-term" excludes.
  MP.filtered = () => {
    const terms = S.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const inc = terms.filter((t) => !t.startsWith("-"));
    const exc = terms.filter((t) => t.startsWith("-") && t.length > 1).map((t) => t.slice(1));
    return MP.entries().filter((e) => {
      if (S.statusFilter === "err" && !A.isFailed(e)) return false;
      if (S.statusFilter === "slow" && !(e.durationMs > A.LIMITS.slow)) return false;
      if (S.statusFilter === "pend" && e.state !== "pending") return false;
      if (S.method !== "all" && e.method !== S.method) return false;
      const hay = `${e.method} ${e.url} ${e.status ?? ""} ${e.error ?? ""}`.toLowerCase();
      if (inc.some((t) => !hay.includes(t))) return false;
      if (exc.some((t) => hay.includes(t))) return false;
      return true;
    }).sort((a, b) => b.id - a.id);
  };

  MP.statusCounts = () => {
    const all = MP.entries();
    return {
      all: all.length,
      err: all.filter(A.isFailed).length,
      slow: all.filter((e) => e.durationMs > A.LIMITS.slow).length,
      pend: all.filter((e) => e.state === "pending").length
    };
  };

  // ---------- init ----------

  MP.init = async () => {
    const q = new URLSearchParams(location.search);
    S.mode = q.get("mode") || "popup";
    document.body.dataset.mode = S.mode;

    let tabId = Number(q.get("tab"));
    if (!tabId) {
      try {
        const [t] = await api.tabs.query({ active: true, currentWindow: true });
        tabId = t ? t.id : 0;
      } catch (_) { tabId = 0; }
    }
    S.tabId = tabId;

    $$("[data-icon]").forEach((el) => { el.innerHTML = MP.icon(el.dataset.icon); });
    wire();
    // The clock counts from the first captured event, so it always matches the data on screen.
    setInterval(() => {
      const times = [...MP.entries().map((e) => e.startTs), ...MP.consoles().map((c) => c.ts)];
      const paused = !!(S.data && S.data.settings && S.data.settings.paused);
      const last = paused ? Math.max(...MP.entries().map((e) => e.endTs ?? e.startTs), ...MP.consoles().map((c) => c.ts)) : Date.now();
      $("#timer").textContent = fmtTimer(times.length ? Math.max(0, last - Math.min(...times)) : 0);
    }, 1000);

    connect();
    const snap = await MP.send({ type: "LIST", tabId });
    if (snap) MP.onSnapshot(snap);
    if (!S.data) {
      S.data = { tabId, entries: [], console: [], settings: {}, pageUrl: "" };
      S.analysis = A.analyze([], [], {});
      MP.render();
    }
  };

  // helpers used by the other modules
  MP.statusTone = (e) => {
    if (e.state === "pending") return "pend";
    if (e.state === "unknown") return "unknown";
    if (A.isCancelled(e)) return "unknown";
    if (A.isFailed(e)) return "err";
    if (e.status >= 300 && e.status < 400) return "redirect";
    return "ok";
  };
  MP.statusText = (e) => {
    if (e.state === "pending") return '<span class="spinner"></span>';
    if (A.isCancelled(e)) return "batal";
    if (e.state === "error" || e.status == null) return e.state === "unknown" ? "?" : "ERR";
    return String(e.status);
  };

  root.MP = MP;
})(typeof window !== "undefined" ? window : globalThis);
