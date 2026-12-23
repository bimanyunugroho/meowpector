// Network view: request list, chronological timeline, and the detail panel with its tabs.
(function (root) {
  "use strict";
  const MP = root.MP;
  const A = root.MeowAnalyzer;
  const { $, esc, icon, state: S } = { $: MP.$, esc: MP.esc, icon: MP.icon, state: MP.state };

  const SHOW_LIMIT = 200 * 1024;

  const METHOD_CLASS = { GET: "m-get", POST: "m-post", PUT: "m-put", PATCH: "m-patch", DELETE: "m-delete" };
  MP.methodPill = (m) => `<span class="m ${METHOD_CLASS[m] || "m-other"}">${esc(m)}</span>`;

  function parts(url) {
    try {
      const u = new URL(url);
      return { host: u.host, path: u.pathname, qs: u.search };
    } catch (_) {
      return { host: "", path: url, qs: "" };
    }
  }
  MP.parts = parts;

  const flagHtml = (entry) => {
    const w = MP.worst(MP.findingsFor(entry.id));
    return w ? `<span class="flag ${w}" title="${w === "critical" ? "Ada masalah serius" : "Ada yang perlu dicek"}"></span>` : "";
  };

  function pathHtml(e) {
    const p = parts(e.url);
    return `${flagHtml(e)}<span class="p-text" title="${esc(e.url)}"><span class="p-host">${esc(p.host)}</span><span class="p-main">${esc(p.path)}</span><span class="p-qs">${esc(p.qs)}</span></span>`;
  }

  function timeTone(e) {
    return A.speed(e.durationMs);
  }

  // ---------- network view ----------

  MP.renderNetwork = () => {
    const counts = MP.statusCounts();
    MP.segButtons($("#statusSeg"), [
      { value: "all", label: "Semua", count: counts.all },
      { value: "err", label: "Gagal", count: counts.err },
      { value: "slow", label: "Lambat", count: counts.slow },
      { value: "pend", label: "Loading", count: counts.pend }
    ], S.statusFilter, (v) => { S.statusFilter = v; MP.renderNetwork(); });

    MP.segButtons($("#modeSeg"), [
      { value: "list", label: "Daftar" },
      { value: "timeline", label: "Urutan" }
    ], S.listMode, (v) => { S.listMode = v; MP.renderNetwork(); });

    const sel = $("#methodSel");
    const methods = [...new Set(MP.entries().map((e) => e.method))].sort();
    const key = methods.join(",");
    if (sel.dataset.key !== key) {
      sel.dataset.key = key;
      sel.innerHTML = `<option value="all">Semua jenis</option>` + methods.map((m) => `<option value="${m}">${m}</option>`).join("");
    }
    sel.value = methods.includes(S.method) ? S.method : "all";
    S.method = sel.value;

    const list = MP.filtered();
    if (S.listMode === "timeline") renderTimeline(list);
    else renderList(list);

    MP.renderDetail();
  };

  function emptyState(kind) {
    if (kind === "none") {
      return `<div class="empty">
        <span class="glyph" style="width:44px;height:44px;color:var(--line-strong)">${icon("cat")}</span>
        <h3>Belum ada request</h3>
        <p>Pakai web-nya kayak biasa. Tiap kali dia ngobrol sama server, muncul di sini.</p>
        <button class="btn" data-act="reload">${icon("reload")}<span>Reload halaman</span></button>
      </div>`;
    }
    return `<div class="empty">
      <h3>Nggak ada yang cocok</h3>
      <p>Coba ganti filter atau kata carinya.</p>
      <button class="btn" data-reset="1">Reset filter</button>
    </div>`;
  }

  function renderList(list) {
    const pane = $("#listPane");
    const head = `<div class="thead"><span>Jenis</span><span>Alamat (URL)</span><span class="r">Status</span><span class="r">Lama</span><span class="r">Ukuran</span></div>`;
    if (!MP.entries().length) {
      pane.innerHTML = head + `<div class="rows">${emptyState("none")}</div>`;
      return;
    }
    if (!list.length) {
      pane.innerHTML = head + `<div class="rows">${emptyState("filter")}</div>`;
      return;
    }
    pane.innerHTML = head + `<div class="rows" tabindex="0" role="listbox" aria-label="Daftar request">` +
      list.map((e) => {
        const tone = MP.statusTone(e);
        const tm = e.durationMs != null ? A.fmtMs(e.durationMs) : e.state === "pending" ? "…" : "—";
        return `<div class="row ${e.id === S.selId ? "sel" : ""}" data-id="${e.id}" role="option" aria-selected="${e.id === S.selId}">
          ${MP.methodPill(e.method)}
          <span class="path">${pathHtml(e)}</span>
          <span class="st ${tone}">${MP.statusText(e)}</span>
          <span class="tm ${timeTone(e)}">${tm}</span>
          <span class="sz">${A.fmtBytes(e.size)}</span>
        </div>`;
      }).join("") + `</div>`;
  }

  function renderTimeline(list) {
    const pane = $("#listPane");
    if (!MP.entries().length) {
      pane.innerHTML = `<div class="tl">${emptyState("none")}</div>`;
      return;
    }
    if (!list.length) {
      pane.innerHTML = `<div class="tl">${emptyState("filter")}</div>`;
      return;
    }
    const ordered = list.slice().sort((a, b) => a.id - b.id);
    const now = Date.now();
    const t0 = Math.min(...ordered.map((e) => e.startTs));
    // The range also covers console events, which can fire after the last request has finished.
    const tEnd = Math.max(...ordered.map((e) => e.endTs ?? now), ...MP.consoles().map((c) => c.ts), t0 + 1);
    const span = Math.max(1, tEnd - t0);
    const pos = (t) => Math.min(100, Math.max(0, ((t - t0) / span) * 100));
    const errors = MP.consoles().filter((c) => c.level !== "warn" && c.ts >= t0 && c.ts <= tEnd);
    const conList = MP.consoles().filter((c) => c.level !== "warn");

    const laneDots = errors.map((c) =>
      `<span class="tl-dot crit" style="left:${pos(c.ts).toFixed(2)}%" title="${esc(c.message.slice(0, 120))}" data-cid="${c.id}"></span>`
    ).join("");

    const rows = ordered.map((e) => {
      const end = e.endTs ?? now;
      const left = pos(e.startTs);
      const width = Math.max(0.5, pos(end) - left);
      const tone = MP.statusTone(e);
      const barTone = tone === "err" ? "err" : tone === "pend" || tone === "unknown" ? "pend" : "ok";
      const attributed = A.consoleFor(e, conList, MP.entries());
      const dots = attributed.map((c) =>
        `<span class="tl-dot ${c.level === "error" || c.level === "uncaught" || c.level === "rejection" ? "crit" : "warn"}" style="left:${pos(c.ts).toFixed(2)}%" title="${esc(c.message.slice(0, 120))}" data-cid="${c.id}"></span>`
      ).join("");
      return `<div class="tl-row ${e.id === S.selId ? "sel" : ""}" data-id="${e.id}" role="option">
        <div class="tl-label">${MP.methodPill(e.method)}<span class="p-text" title="${esc(e.url)}">${esc(parts(e.url).path)}</span></div>
        <div class="tl-track"><span class="tl-bar ${barTone}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></span>${dots}</div>
        <span class="tl-time ${timeTone(e)}">${e.durationMs != null ? A.fmtMs(e.durationMs) : "…"}</span>
      </div>`;
    }).join("");

    pane.innerHTML = `<div class="tl">
      <div class="tl-head"><span>Request</span><div class="tl-axis"><span>0 ms</span><span>${A.fmtMs(span / 2)}</span><span>${A.fmtMs(span)}</span></div><span class="r">Lama</span></div>
      <div class="tl-row" title="Titik merah = error di halaman">
        <div class="tl-label"><span class="tl-konsol">Error di halaman</span></div>
        <div class="tl-track">${laneDots}</div>
        <span class="tl-time">${errors.length}</span>
      </div>
      ${rows}
    </div>`;
  }

  // ---------- detail ----------

  MP.SEV = { critical: "Parah", warning: "Cek dulu", info: "Saran" };

  MP.findingCard = (f) => {
    const sevLabel = MP.SEV[f.severity] || f.severity;
    const conf = A.CONF[f.confidence] || f.confidence;
    const pasti = conf === A.CONF.sure ? "pasti" : "";
    const ev = (f.evidence || []).map((x) => `<li>${esc(x)}</li>`).join("");
    return `<div class="finding ${esc(f.severity)}">
      <div class="f-title"><span class="sev ${esc(f.severity)}">${sevLabel}</span><span>${esc(f.title)}</span><span class="conf ${pasti}">${esc(conf)}</span></div>
      <p class="f-sum">${esc(f.summary)}</p>
      ${ev ? `<ul class="f-ev">${ev}</ul>` : ""}
      ${f.cause ? `<div class="f-block"><b>Kenapa?</b> ${esc(f.cause)}</div>` : ""}
      ${f.action ? `<div class="f-act"><b>Coba ini:</b> ${esc(f.action)}</div>` : ""}
    </div>`;
  };

  MP.kv = (rows) => `<div class="kv">${rows.map(([k, v, c]) =>
    `<div><span class="k">${esc(k)}</span><span class="v">${v}</span><span class="c">${c != null ? MP.copyBtn(c, `Salin ${k.toLowerCase()}`) : ""}</span></div>`
  ).join("")}</div>`;

  MP.highlightJson = (obj) => {
    const raw = JSON.stringify(obj, null, 2);
    const re = /("(?:\\.|[^"\\])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
    let out = "", last = 0, m;
    while ((m = re.exec(raw))) {
      out += esc(raw.slice(last, m.index));
      const t = m[0];
      const cls = t[0] === '"' ? (m[2] ? "j-key" : "j-str") : /^(true|false|null)$/.test(t) ? "j-lit" : "j-num";
      out += `<span class="${cls}">${esc(t)}</span>`;
      last = m.index + t.length;
    }
    return out + esc(raw.slice(last));
  };

  // Shows JSON if it parses, otherwise the raw text. Caps very large bodies for the view only.
  function bodyBlock(text, opts = {}) {
    if (text == null) return "";
    if (opts.mask && !S.reveal) text = A.redactBody(text, "••••••");
    const big = text.length > SHOW_LIMIT;
    const shown = big ? text.slice(0, SHOW_LIMIT) : text;
    let obj;
    try { obj = JSON.parse(shown); } catch (_) { obj = undefined; }
    // A truncated body is never valid JSON, so it is shown as plain text.
    const html = obj !== undefined && !big
      ? MP.highlightJson(obj)
      : esc(shown);
    const note = big ? `<p class="note">Yang ditampilin cuma ${A.fmtBytes(SHOW_LIMIT)} pertama dari ${A.fmtBytes(text.length)}.</p>` : "";
    return `<pre class="code">${html}</pre>${note}`;
  }

  function maskedRows(list, isSensitive) {
    return list.map((h) => {
      const hidden = isSensitive(h.name) && !S.reveal;
      const value = hidden ? `<span class="masked">•••••• diumpetin</span>` : esc(h.value);
      return `<tr><td class="hn">${esc(h.name)}</td><td class="hv">${value}</td><td class="hc">${MP.copyBtn(h.value, `Salin ${h.name}`)}</td></tr>`;
    }).join("");
  }

  MP.renderDetail = () => {
    const pane = $("#detail");
    const e = MP.selected();
    $("#split").classList.toggle("has-detail", !!e);
    if (!e) {
      pane.innerHTML = `<div class="empty">
        <span class="glyph" style="width:44px;height:44px;color:var(--line-strong)">${icon("cat")}</span>
        <h3>Pilih salah satu</h3>
        <p>Klik barisnya, nanti keliatan oke atau nggak, plus apa yang dikirim dan dibales.</p>
      </div>`;
      return;
    }
    const d = S.detail && S.detail.id === e.id ? S.detail : null;
    const p = parts(e.url);
    const tone = MP.statusTone(e);
    const statusLabel = e.state === "pending" ? "Loading" : MP.statusText(e) === "batal" ? "Dibatalin" : e.status ? `${e.status}${e.statusText ? " " + e.statusText : ""}` : "Gagal";
    const fnd = MP.findingsFor(e.id);
    const related = A.consoleFor(e, MP.consoles(), MP.entries());
    const tabs = [
      { id: "overview", label: "Kesimpulan", dot: MP.worst(fnd) },
      { id: "headers", label: "Header" },
      { id: "payload", label: "Dikirim" },
      { id: "response", label: "Balasan" },
      { id: "timeline", label: "Waktu", dot: related.some((c) => c.level !== "warn") ? "critical" : null }
    ];

    const bodyScroll = pane.querySelector(".d-body");
    const sameSel = bodyScroll && bodyScroll.dataset.id === String(e.id);
    const top = sameSel ? bodyScroll.scrollTop : 0;

    const head = `<div class="d-head">
      <div class="d-top">
        <button class="icon-btn back" data-act="close" title="Balik ke daftar" aria-label="Balik">${icon("back")}</button>
        ${MP.methodPill(e.method)}
        <span class="d-url" title="${esc(e.url)}"><span class="p-host">${esc(p.host)}</span>${esc(p.path)}<span class="p-qs">${esc(p.qs)}</span></span>
        <button class="icon-btn" data-act="copy-url" title="Salin URL" aria-label="Salin URL">${icon("copy")}</button>
        <button class="icon-btn close" data-act="close" title="Tutup" aria-label="Tutup">${icon("close")}</button>
      </div>
      <div class="d-meta">
        <span class="pill ${tone}">${esc(statusLabel)}</span>
        <span>${e.durationMs != null ? A.fmtMs(e.durationMs) : "loading"}</span>
        <span>${A.fmtBytes(e.size)}</span>
        <span>${A.clock(e.startTs)}</span>
        <div class="d-actions">
          <button class="btn sm" data-act="copy-curl">cURL</button>
          <button class="btn sm primary" data-act="to-report">Lapor bug</button>
        </div>
      </div>
    </div>`;

    const tabBar = `<nav class="d-tabs" role="tablist">${tabs.map((t) =>
      `<button role="tab" aria-selected="${S.detailTab === t.id}" data-dtab="${t.id}">${t.label}${t.dot ? `<span class="dot ${t.dot}"></span>` : ""}</button>`
    ).join("")}</nav>`;

    let body;
    if (!d) body = `<div class="empty"><span class="spinner"></span><p>Bentar, lagi diambil…</p></div>`;
    else if (S.detailTab === "overview") body = renderOverview(e, d, fnd, related);
    else if (S.detailTab === "headers") body = renderHeaders(d);
    else if (S.detailTab === "payload") body = renderPayload(d);
    else if (S.detailTab === "response") body = renderResponse(d);
    else body = renderTimelineTab(e, d, related);

    pane.innerHTML = head + tabBar + `<div class="d-body" data-id="${e.id}">${body}</div>`;
    const nb = pane.querySelector(".d-body");
    if (sameSel) nb.scrollTop = top;
  };

  function renderOverview(e, d, fnd, related) {
    const pageUrl = S.data.pages && S.data.pages[e.pageId];
    const redirects = d.redirects || e.redirects || [];
    const rows = [
      ["Endpoint", `${esc(e.method)} ${esc(A.normalizePath(parts(e.url).path))}`, null],
      ["Halaman", esc(pageUrl || "—"), pageUrl || null]
    ];
    if (redirects.length) {
      rows.push(["Redirect", redirects.map((r) => `${r.status} → ${esc(parts(r.to).path)}`).join("<br>"), null]);
      rows.push(["Tujuan akhir", esc(d.finalUrl || e.finalUrl || ""), d.finalUrl || e.finalUrl || null]);
    }
    rows.push(["Token login", d.auth ? "Dikirim (Authorization)" : "Nggak dikirim", null]);
    rows.push(["Cookie", d.cookie ? "Dikirim" : "Nggak dikirim", null]);
    if (d.retryAfter || e.retryAfter) rows.push(["Retry-After", esc(d.retryAfter || e.retryAfter), null]);
    if (e.error) rows.push(["Error", esc(e.error), e.error]);

    const f = fnd.length
      ? fnd.map(MP.findingCard).join("")
      : `<div class="clean">${icon("ok")}<span>Nggak nemu masalah di request ini.</span></div>`;
    const v = A.verdictFor(e, fnd, related);

    const consoleRow = related.length
      ? `<div class="block"><div class="block-head"><h4>Error yang muncul habis ini</h4><span class="meta">${related.length}</span><span class="spacer"></span><button class="subtle-btn" data-act="go-console">Lihat semua</button></div>
         <div class="c-list">${related.slice(0, 3).map((c) => `<div class="c-item" data-cid="${c.id}"><span class="t">${A.clock(c.ts)}</span><span class="lvl ${c.level}">${esc(c.level)}</span><span class="msg">${esc(c.message.split("\n")[0])}</span></div>`).join("")}</div></div>`
      : "";

    return `<div class="verdict ${v.level}"><span aria-hidden="true">${v.icon}</span><b>${v.title}</b></div>
      <div class="block"><div class="block-head"><h4>Hasil cek</h4>${fnd.length ? `<span class="meta">${fnd.length} temuan</span>` : ""}</div>${f}</div>
      ${consoleRow}
      <div class="block"><div class="block-head"><h4>Detail</h4></div>${MP.kv(rows)}</div>`;
  }

  function renderHeaders(d) {
    const req = d.reqHeaders || [];
    const res = d.resHeaders || [];
    const toggle = `<button class="subtle-btn" data-act="reveal">${S.reveal ? "Umpetin lagi" : "Tampilin yang rahasia"}</button>`;
    const table = (list, isSens) => list.length
      ? `<table class="headers">${maskedRows(list, isSens)}</table>`
      : `<p class="muted">Nggak ada header.</p>`;
    return `<div class="block"><div class="block-head"><h4>Header yang dikirim</h4><span class="meta">${req.length}</span><span class="spacer"></span>${toggle}</div>${table(req, (n) => A.SENSITIVE_HEADER.test(n))}</div>
      <div class="block"><div class="block-head"><h4>Header balasan</h4><span class="meta">${res.length}</span></div>${table(res, (n) => A.SENSITIVE_HEADER.test(n))}</div>`;
  }

  function renderPayload(d) {
    const url = new URL(d.url, "http://x");
    const q = [...url.searchParams.entries()];
    const ct = (d.reqHeaders || []).find((h) => h.name.toLowerCase() === "content-type");
    let html = "";
    if (q.length) {
      html += `<div class="block"><div class="block-head"><h4>Parameter di URL</h4><span class="meta">${q.length}</span></div>
        <table class="params">${q.map(([k, v]) => {
          const hide = A.isSensitiveKey(k) && !S.reveal;
          return `<tr><td>${esc(k)}</td><td>${hide ? `<span class="masked">•••••• diumpetin</span>` : esc(v)}</td></tr>`;
        }).join("")}</table></div>`;
    }
    if (d.reqForm && d.reqForm.length) {
      html += `<div class="block"><div class="block-head"><h4>Isian form</h4><span class="meta">${d.reqForm.length} field${ct ? ` · ${esc(ct.value.split(";")[0])}` : ""}</span></div>
        <table class="params">${d.reqForm.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${A.isSensitiveKey(k) && !S.reveal ? '<span class="masked">•••••• diumpetin</span>' : esc(v)}</td></tr>`).join("")}</table>
        <details class="raw"><summary>Versi mentah</summary>${bodyBlock(d.reqBody || "", { mask: true })}</details></div>`;
    } else if (d.reqBody) {
      html += `<div class="block"><div class="block-head"><h4>Data yang dikirim</h4><span class="meta">${ct ? esc(ct.value.split(";")[0]) : "teks"}</span><span class="spacer"></span>${MP.copyBtn(d.reqBody, "Salin data")}</div>${bodyBlock(d.reqBody, { mask: true })}</div>`;
    }
    if (!html) html = `<div class="empty"><h3>Nggak ngirim apa-apa</h3><p>Request ini cuma "nanya", nggak bawa data tambahan.</p></div>`;
    return html;
  }

  function renderResponse(d) {
    const redirects = d.redirects || [];
    let note = "";
    if (redirects.length) {
      note = `<p class="note" style="color:var(--navy)">Sempet dialihin (redirect ${redirects.map((r) => r.status).join(" → ")}) ke <b>${esc(parts(d.finalUrl || d.url).path)}</b>. Yang di bawah ini balasan terakhirnya.</p>`;
    }
    const keys = d.digest && d.digest.keys && d.digest.keys.length
      ? `<p class="muted" style="margin:0 0 10px">Field yang ada: ${d.digest.keys.slice(0, 12).map((k) => `<span class="mono">${esc(k)}</span>`).join(", ")}</p>`
      : "";
    if (d.state === "pending") return `${note}<div class="empty"><span class="spinner"></span><p>Nunggu balasan server.</p></div>`;
    if (d.bodySkipped) return `${note}<div class="empty"><h3>Isinya nggak direkam</h3><p>Tipenya file/stream, atau kegedean.</p></div>`;
    if (d.resBody == null) return `${note}<div class="empty"><h3>Balasannya kosong</h3><p>Nggak ada isi yang kerekam. Kalau harusnya ada, coba reload halaman.</p></div>`;
    return `${note}<div class="block"><div class="block-head"><h4>Balasan server</h4><span class="meta">${A.fmtBytes(d.size)}${d.truncated || d.bodyTruncated ? " · dipotong" : ""}</span><span class="spacer"></span>${MP.copyBtn(d.resBody, "Salin balasan")}</div>${keys}${bodyBlock(d.resBody, { mask: true })}</div>`;
  }

  function renderTimelineTab(e, d, related) {
    const ttfb = d.ttfbMs ?? null;
    const dl = d.downloadMs ?? null;
    const total = (ttfb || 0) + (dl || 0);
    let bar = "";
    if (e.state === "pending") {
      bar = `<p class="muted">Masih loading. Rinciannya muncul kalau udah kelar.</p>`;
    } else if (ttfb != null) {
      const wPct = total ? (ttfb / total) * 100 : 50;
      bar = `<div class="phases" aria-label="Fase request">
          <div class="phase wait" style="width:${wPct.toFixed(1)}%">Nunggu server</div>
          <div class="phase dl" style="width:${(100 - wPct).toFixed(1)}%">Download</div>
        </div>
        <div class="phase-legend">
          <span><i style="background:var(--navy)"></i>Nunggu server ${A.fmtMs(ttfb)}</span>
          <span><i style="background:var(--ginger)"></i>Download ${A.fmtMs(dl)}</span>
          <span><b>Total ${A.fmtMs(e.durationMs)}</b></span>
        </div>`;
    } else {
      bar = `<p class="muted">Rincian waktunya nggak kerekam.</p>`;
    }
    const cons = related.length
      ? `<div class="c-list">${related.map((c) => `<div class="c-item" data-cid="${c.id}"><span class="t">${A.clock(c.ts)}</span><span class="lvl ${c.level}">${esc(c.level)}</span><span class="msg">${esc(c.message.split("\n")[0])}</span></div>`).join("")}</div>`
      : `<p class="muted">Nggak ada error yang muncul habis request ini.</p>`;
    return `<div class="block"><div class="block-head"><h4>Lamanya di mana?</h4></div>${bar}</div>
      <div class="block"><div class="block-head"><h4>Error yang muncul habis ini</h4><span class="meta">${related.length}</span></div>${cons}</div>`;
  }

  // Console jump from a detail or timeline marker: open Console with that event selected.
  MP.jumpToConsole = (cid) => {
    S.consoleSel = cid;
    S.level = "all";
    S.consoleQ = "";
    S.onlyRelated = false;
    $("#consoleQ").value = "";
    MP.setView("console");
  };

  MP.resetFilters = () => {
    S.statusFilter = "all";
    S.method = "all";
    S.q = "";
    $("#q").value = "";
    MP.renderNetwork();
  };
})(typeof window !== "undefined" ? window : globalThis);
