// Console, Insights and Report views.
(function (root) {
  "use strict";
  const MP = root.MP;
  const A = root.MeowAnalyzer;
  const { $, esc, icon, state: S } = { $: MP.$, esc: MP.esc, icon: MP.icon, state: MP.state };

  const LEVEL_LABEL = { error: "Error", uncaught: "Uncaught", rejection: "Promise", warn: "Warn" };
  const isErr = (c) => c.level !== "warn";

  // ---------- console ----------

  MP.renderConsole = () => {
    const all = MP.consoles();
    const errCount = all.filter(isErr).length;
    MP.segButtons($("#levelSeg"), [
      { value: "all", label: "Semua", count: all.length },
      { value: "error", label: "Error", count: errCount },
      { value: "warn", label: "Warning", count: all.length - errCount }
    ], S.level, (v) => { S.level = v; MP.renderConsole(); });

    const selected = MP.selected();
    const onlyRelated = $("#onlyRelated");
    onlyRelated.checked = S.onlyRelated;
    onlyRelated.disabled = !selected;

    const q = S.consoleQ.trim().toLowerCase();
    let list = all.slice().sort((a, b) => b.id - a.id);
    if (S.level === "error") list = list.filter(isErr);
    if (S.level === "warn") list = list.filter((c) => c.level === "warn");
    if (S.onlyRelated && selected) {
      const rel = new Set(A.relatedConsole(selected, all).map((c) => c.id));
      list = list.filter((c) => rel.has(c.id));
    }
    if (q) list = list.filter((c) => c.message.toLowerCase().includes(q));

    const box = $("#consoleList");
    if (!all.length) {
      box.innerHTML = `<div class="empty"><span class="glyph" style="width:44px;height:44px;color:var(--line-strong)">${icon("ok")}</span><h3>Console bersih</h3><p>Error JavaScript, peringatan, dan promise yang gagal akan tampil di sini, lengkap dengan request yang terkait.</p></div>`;
      return;
    }
    if (!list.length) {
      box.innerHTML = `<div class="empty"><h3>Tidak ada yang cocok</h3><p>${S.onlyRelated && selected ? "Tidak ada console event terkait request ini." : "Coba ubah filter level atau kata pencarian."}</p></div>`;
      return;
    }
    box.innerHTML = list.map((c) => {
      const file = c.source ? c.source.split("/").pop() : "";
      const src = file ? `${file}${c.line ? `:${c.line}` : ""}` : "";
      const pre = A.precedingRequest(c, MP.entries());
      const go = pre ? `<button class="go" data-go="${pre.id}" title="Buka request yang terjadi sebelum error ini">Lihat request</button>` : `<span class="src"></span>`;
      const stack = S.consoleSel === c.id && c.stack ? `<pre class="cl-stack">${esc(c.stack)}</pre>` : "";
      const reqInfo = pre ? `<span class="src">dari ${esc(pre.method)} ${esc(MP.parts(pre.url).path)} · ${A.clock(pre.endTs ?? pre.startTs)}</span>` : "";
      return `<div class="cl-row ${S.consoleSel === c.id ? "sel" : ""}" data-cid="${c.id}">
        <span class="t">${A.clock(c.ts)}</span>
        <span class="lvl ${c.level}">${LEVEL_LABEL[c.level] || esc(c.level)}</span>
        <div class="msg" title="Klik untuk melihat stack trace">${esc(c.message.split("\n")[0])}${src ? `<div class="src">${esc(src)}</div>` : ""}${reqInfo}</div>
        ${go}
        ${stack}
      </div>`;
    }).join("");
  };

  // ---------- insights ----------

  MP._findings = [];

  MP.renderInsights = () => {
    const st = S.analysis.stats;
    const endpoints = S.analysis.endpoints;
    const f = S.analysis.findings;
    MP._findings = f;

    const kpis = [
      { lbl: "Request", val: st.total },
      { lbl: "Tingkat gagal", val: `${Math.round(st.errorRate * 100)}%`, cls: st.errorRate > 0 ? "bad" : "" },
      { lbl: "Median", val: A.fmtMs(st.p50) },
      { lbl: "p95", val: A.fmtMs(st.p95), cls: st.p95 > A.LIMITS.slow ? "bad" : "" },
      { lbl: "Error JS", val: st.jsErrors, cls: st.jsErrors ? "bad" : "" }
    ];

    const order = Object.keys(A.CATEGORY);
    const groups = f.slice().sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
    const findingRows = groups.length
      ? groups.map((x, i) => {
          const sevLabel = { critical: "Kritis", warning: "Peringatan", info: "Info" }[x.severity];
          const conf = A.CONF[x.confidence] || x.confidence;
          return `<div class="fi" data-fi="${i}">
            <span class="muted" style="font-size:12px">${esc(A.CATEGORY[x.category] || x.category)}</span>
            <div><div class="t">${esc(x.title)}</div>
              <div class="s">${esc(x.summary)}</div>
              <div class="ep">${esc(x.label)}${x.host ? ` · ${esc(x.host)}` : ""} · ${esc(conf)}</div></div>
            <span class="sev ${esc(x.severity)}">${sevLabel}</span>
          </div>`;
        }).join("")
      : `<div class="clean" style="margin:14px">${icon("ok")}<span>Tidak ada temuan. Pola request yang sehat, sejauh yang bisa diukur dari data ini.</span></div>`;

    const epRows = endpoints.length
      ? endpoints.map((ep) => `<tr data-eid="${ep.lastId}">
          <td><div class="ep-name">${MP.methodPill(ep.method)}<code title="${esc(ep.host ? ep.host + ep.path : ep.path)}">${esc(ep.path)}</code></div></td>
          <td>${ep.calls}</td>
          <td class="${ep.errors ? "bad" : ""}">${ep.errors}</td>
          <td class="${ep.p95 > A.LIMITS.critical ? "slow" : ep.p95 > A.LIMITS.slow ? "medium" : ""}">${A.fmtMs(ep.p50)}</td>
          <td class="${ep.p95 > A.LIMITS.critical ? "slow" : ep.p95 > A.LIMITS.slow ? "medium" : ""}">${A.fmtMs(ep.p95)}</td>
        </tr>`).join("")
      : `<tr><td colspan="5" class="muted" style="text-align:left;padding:14px">Belum ada endpoint.</td></tr>`;

    $("#vInsights").innerHTML = `
      <div class="kpis">${kpis.map((k) => `<div class="kpi"><div class="val ${k.cls || ""}">${k.val}</div><div class="lbl">${esc(k.lbl)}</div></div>`).join("")}</div>
      <div class="ins-grid">
        <section class="panel">
          <h3>Temuan <span class="meta">${f.length ? `${f.length} · diurutkan dari yang paling kritis` : "berdasarkan data yang tertangkap"}</span></h3>
          <div class="panel-scroll">${findingRows}</div>
        </section>
        <section class="panel">
          <h3>Endpoint <span class="meta">klik untuk membuka request terakhir</span></h3>
          <div class="panel-scroll">
            <table class="eps">
              <thead><tr><th>Endpoint</th><th>Calls</th><th>Gagal</th><th>p50</th><th>p95</th></tr></thead>
              <tbody>${epRows}</tbody>
            </table>
          </div>
        </section>
      </div>`;
  };

  MP.onInsightsClick = (ev) => {
    const fi = ev.target.closest("[data-fi]");
    if (fi) {
      const x = MP._findings[Number(fi.dataset.fi)];
      if (!x || !x.entryIds.length) return;
      S.view = "network";
      S.statusFilter = "all";
      S.selId = x.entryIds[x.entryIds.length - 1];
      S.detail = null;
      S.detailKey = null;
      S.detailTab = "overview";
      MP.render();
      MP.loadDetail();
      return;
    }
    const row = ev.target.closest("[data-eid]");
    if (row) {
      S.view = "network";
      MP.select(Number(row.dataset.eid), { tab: "overview" });
      MP.render();
    }
  };

  // ---------- report ----------

  // The request the report is about: the chosen one, else the newest with a problem, else the newest.
  MP.reportEntry = () => {
    const list = MP.entries();
    if (S.report.entryId != null) {
      const picked = list.find((e) => e.id === S.report.entryId);
      if (picked) return picked;
    }
    const withIssue = list.slice().reverse().find((e) => MP.findingsFor(e.id).length);
    return withIssue || list[list.length - 1] || null;
  };

  let reportBuilt = false;

  MP.renderReport = () => {
    const box = $("#vReport");
    const list = MP.entries();
    if (!list.length) {
      box.innerHTML = `<div class="empty" style="flex:1"><span class="glyph" style="width:44px;height:44px;color:var(--line-strong)">${icon("report")}</span><h3>Belum ada yang dilaporkan</h3><p>Reproduksi bug di halaman, lalu kembali ke sini. Laporan dibuat dari request dan error yang tertangkap.</p></div>`;
      reportBuilt = false;
      return;
    }
    if (!reportBuilt) {
      box.innerHTML = `
        <div class="report">
          <aside class="opts">
            <div class="pick">
              <h4>Request</h4>
              <select id="rptEntry" aria-label="Pilih request"></select>
            </div>
            <div>
              <h4>Sertakan</h4>
              <label class="opt"><input type="checkbox" data-opt="req"><span>Request<small>Cara memanggil endpoint dan body yang dikirim</small></span></label>
              <label class="opt"><input type="checkbox" data-opt="res"><span>Response<small>Status dan body, dipotong jika panjang</small></span></label>
              <label class="opt"><input type="checkbox" data-opt="con"><span>Console terkait<small>Error ±60 detik dari request</small></span></label>
              <label class="opt"><input type="checkbox" data-opt="fnd"><span>Analisis<small>Temuan beserta bukti dan tingkat keyakinannya</small></span></label>
            </div>
            <div>
              <h4>Screenshot</h4>
              <button class="btn block" data-act="shot">${icon("camera")}<span>Ambil dari tab</span></button>
              <p class="muted" style="font-size:11.5px;margin:6px 0 0">Tab halaman harus sedang aktif saat mengambil.</p>
              <div id="rptShot"></div>
            </div>
            <div>
              <h4>Ekspor</h4>
              <div style="display:flex;flex-direction:column;gap:6px">
                <button class="btn primary block" data-act="rpt-copy">${icon("copy")}<span>Salin Markdown</span></button>
                <button class="btn block" data-act="rpt-dl">${icon("download")}<span>Unduh .md</span></button>
              </div>
            </div>
          </aside>
          <section class="preview-pane">
            <div class="preview-head"><b>Pratinjau</b><span class="spacer"></span><span class="muted" style="font-size:12px">Siap ditempel ke Jira, GitHub, atau Linear</span></div>
            <pre class="preview" id="rptPreview" tabindex="0"></pre>
          </section>
        </div>`;
      reportBuilt = true;
    }

    const sel = $("#rptEntry");
    const recent = list.slice().reverse().slice(0, 100);
    const key = recent.map((e) => e.id).join(",");
    const current = MP.reportEntry();
    if (sel.dataset.key !== key) {
      sel.dataset.key = key;
      sel.innerHTML = recent.map((e) => {
        const p = MP.parts(e.url);
        const st = e.status ?? (e.state === "pending" ? "…" : "ERR");
        return `<option value="${e.id}">${esc(e.method)} ${esc(p.path)} · ${st}</option>`;
      }).join("");
    }
    sel.value = current ? String(current.id) : "";

    $$opt("req").checked = S.report.req;
    $$opt("res").checked = S.report.res;
    $$opt("con").checked = S.report.con;
    $$opt("fnd").checked = S.report.fnd;

    const shot = $("#rptShot");
    shot.innerHTML = S.report.shotErr
      ? `<p class="shot err" style="margin:8px 0 0;padding:0;border:0">${esc(S.report.shotErr)}</p>`
      : S.report.shot
        ? `<div class="shot" style="padding:8px 0 0;border:0"><img src="${S.report.shot}" alt="Screenshot tab"><button class="btn sm" data-act="shot-dl">${icon("download")}<span>PNG</span></button></div>`
        : "";

    MP.renderReportPreview();
  };

  function $$opt(name) {
    return document.querySelector(`#vReport [data-opt="${name}"]`);
  }

  MP.reportMarkdown = () => {
    const e = MP.reportEntry();
    if (!e) return "";
    const d = S.detail && S.detail.id === e.id ? S.detail : null;
    const REPORT_WINDOW = 60000;
    const ctx = {
      pageUrl: (S.data.pages && S.data.pages[e.pageId]) || S.data.pageUrl || "",
      related: MP.consoles().filter((c) => c.pageId === e.pageId && Math.abs(c.ts - e.startTs) <= REPORT_WINDOW),
      findings: MP.findingsFor(e.id)
    };
    return root.MR.buildMarkdown(e, d, ctx, { ...S.report, shot: !!S.report.shot });
  };

  MP.renderReportPreview = () => {
    const pre = $("#rptPreview");
    if (!pre) return;
    const e = MP.reportEntry();
    if (!e) { pre.textContent = ""; return; }
    const hasDetail = S.detail && S.detail.id === e.id;
    if (!hasDetail) {
      pre.textContent = "Memuat detail request…";
      return;
    }
    pre.textContent = MP.reportMarkdown();
  };

  MP.onReportChange = (ev) => {
    const t = ev.target;
    if (t.id === "rptEntry") {
      S.report.entryId = Number(t.value);
      S.detail = null;
      S.detailKey = null;
      MP.loadDetail();
      MP.renderReportPreview();
      return;
    }
    if (t.dataset.opt) {
      S.report[{ req: "req", res: "res", con: "con", fnd: "fnd" }[t.dataset.opt]] = t.checked;
      MP.renderReportPreview();
    }
  };

  function download(name, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  MP.onReportClick = async (ev) => {
    const act = ev.target.closest("[data-act]");
    if (!act) return;
    const a = act.dataset.act;
    if (a === "rpt-copy") {
      const md = MP.reportMarkdown();
      if (!md) return;
      MP.toast((await MP.copy(md)) ? "Laporan Markdown disalin" : "Gagal menyalin");
    } else if (a === "rpt-dl") {
      const md = MP.reportMarkdown();
      if (!md) return;
      const e = MP.reportEntry();
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      download(`meowpector-${e.method}-${e.status ?? "err"}-${stamp}.md`, new Blob([md], { type: "text/markdown" }));
      MP.toast("Laporan diunduh");
    } else if (a === "shot") {
      S.report.shotErr = "";
      const res = await MP.send({ type: "SCREENSHOT", tabId: S.tabId });
      if (res && res.dataUrl) {
        S.report.shot = res.dataUrl;
        MP.toast("Screenshot diambil");
      } else {
        S.report.shot = null;
        S.report.shotErr = (res && res.error) || "Screenshot gagal diambil.";
      }
      MP.renderReport();
    } else if (a === "shot-dl" && S.report.shot) {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const blob = await (await fetch(S.report.shot)).blob();
      download(`meowpector-screenshot-${stamp}.png`, blob);
    }
  };

})(typeof window !== "undefined" ? window : globalThis);
