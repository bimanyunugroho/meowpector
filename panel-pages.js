// Console, Insights and Report views.
(function (root) {
  "use strict";
  const MP = root.MP;
  const A = root.MeowAnalyzer;
  const { $, esc, icon, state: S } = { $: MP.$, esc: MP.esc, icon: MP.icon, state: MP.state };

  const LEVEL_LABEL = { error: "Error", uncaught: "Crash", rejection: "Promise", warn: "Warning" };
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
      const rel = new Set(A.consoleFor(selected, all, MP.entries()).map((c) => c.id));
      list = list.filter((c) => rel.has(c.id));
    }
    if (q) list = list.filter((c) => c.message.toLowerCase().includes(q));

    const box = $("#consoleList");
    if (!all.length) {
      box.innerHTML = `<div class="empty"><span class="glyph" style="width:44px;height:44px;color:var(--line-strong)">${icon("ok")}</span><h3>Bersih, nggak ada error</h3><p>Kalau web-nya error, muncul di sini, lengkap sama request yang jalan sebelumnya.</p></div>`;
      return;
    }
    if (!list.length) {
      box.innerHTML = `<div class="empty"><h3>Nggak ada yang cocok</h3><p>${S.onlyRelated && selected ? "Request ini nggak bikin error apa-apa." : "Coba ganti filter atau kata carinya."}</p></div>`;
      return;
    }
    box.innerHTML = list.map((c) => {
      const file = c.source ? c.source.split("/").pop() : "";
      const src = file ? `${file}${c.line ? `:${c.line}` : ""}` : "";
      const pre = A.precedingRequest(c, MP.entries());
      const go = pre ? `<button class="go" data-go="${pre.id}" title="Buka request yang jalan sebelum error ini">Lihat request</button>` : `<span class="src"></span>`;
      const stack = S.consoleSel === c.id && c.stack ? `<pre class="cl-stack">${esc(c.stack)}</pre>` : "";
      const reqInfo = pre ? `<span class="src">habis ${esc(pre.method)} ${esc(MP.parts(pre.url).path)} · ${A.clock(pre.endTs ?? pre.startTs)}</span>` : "";
      return `<div class="cl-row ${S.consoleSel === c.id ? "sel" : ""}" data-cid="${c.id}">
        <span class="t">${A.clock(c.ts)}</span>
        <span class="lvl ${c.level}">${LEVEL_LABEL[c.level] || esc(c.level)}</span>
        <div class="msg" title="Klik buat lihat baris kodenya">${esc(c.message.split("\n")[0])}${src ? `<div class="src">${esc(src)}</div>` : ""}${reqInfo}</div>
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
      { lbl: "Persen gagal", val: `${Math.round(st.errorRate * 100)}%`, cls: st.errorRate > 0 ? "bad" : "" },
      { lbl: "Biasanya", val: A.fmtMs(st.p50) },
      { lbl: "Paling lemot (p95)", val: A.fmtMs(st.p95), cls: st.p95 > A.LIMITS.slow ? "bad" : "" },
      { lbl: "Error halaman", val: st.jsErrors, cls: st.jsErrors ? "bad" : "" }
    ];

    const order = Object.keys(A.CATEGORY);
    const groups = f.slice().sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
    const findingRows = groups.length
      ? groups.map((x, i) => {
          const sevLabel = MP.SEV[x.severity];
          const conf = A.CONF[x.confidence] || x.confidence;
          return `<div class="fi" data-fi="${i}">
            <span class="muted" style="font-size:12px">${esc(A.CATEGORY[x.category] || x.category)}</span>
            <div><div class="t">${esc(x.title)}</div>
              <div class="s">${esc(x.summary)}</div>
              <div class="ep">${[x.label, x.host, conf].filter(Boolean).map(esc).join(" · ")}</div></div>
            <span class="sev ${esc(x.severity)}">${sevLabel}</span>
          </div>`;
        }).join("")
      : `<div class="clean" style="margin:14px">${icon("ok")}<span>Nggak ada temuan. Dari data yang kerekam, semuanya sehat.</span></div>`;

    const epRows = endpoints.length
      ? endpoints.map((ep) => `<tr data-eid="${ep.lastId}">
          <td><div class="ep-name">${MP.methodPill(ep.method)}<code title="${esc(ep.host ? ep.host + ep.path : ep.path)}">${esc(ep.path)}</code></div></td>
          <td>${ep.calls}</td>
          <td class="${ep.errors ? "bad" : ""}">${ep.errors}</td>
          <td class="${ep.p95 > A.LIMITS.critical ? "slow" : ep.p95 > A.LIMITS.slow ? "medium" : ""}">${A.fmtMs(ep.p50)}</td>
          <td class="${ep.p95 > A.LIMITS.critical ? "slow" : ep.p95 > A.LIMITS.slow ? "medium" : ""}">${A.fmtMs(ep.p95)}</td>
        </tr>`).join("")
      : `<tr><td colspan="5" class="muted" style="text-align:left;padding:14px">Belum ada data.</td></tr>`;

    $("#vInsights").innerHTML = `
      <div class="kpis">${kpis.map((k) => `<div class="kpi"><div class="val ${k.cls || ""}">${k.val}</div><div class="lbl">${esc(k.lbl)}</div></div>`).join("")}</div>
      <div class="ins-grid">
        <section class="panel">
          <h3>Temuan <span class="meta">${f.length ? `${f.length} · yang paling parah di atas` : "dari data yang kerekam"}</span></h3>
          <div class="panel-scroll">${findingRows}</div>
        </section>
        <section class="panel">
          <h3>Per alamat API <span class="meta">klik buat buka yang terakhir</span></h3>
          <div class="panel-scroll">
            <table class="eps">
              <thead><tr><th>Alamat</th><th>Dipanggil</th><th>Gagal</th><th>Biasa</th><th>p95</th></tr></thead>
              <tbody>${epRows}</tbody>
            </table>
          </div>
        </section>
      </div>`;
  };

  MP.openFinding = (x) => {
    if (x.entryIds.length) MP.openRequest(x.entryIds[x.entryIds.length - 1]);
    else if (x.consoleIds.length) MP.jumpToConsole(x.consoleIds[0]);
  };

  MP.onInsightsClick = (ev) => {
    const fi = ev.target.closest("[data-fi]");
    if (fi) {
      const x = MP._findings[Number(fi.dataset.fi)];
      if (x) MP.openFinding(x);
      return;
    }
    const row = ev.target.closest("[data-eid]");
    if (row) MP.openRequest(Number(row.dataset.eid));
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
      box.innerHTML = `<div class="empty" style="flex:1"><span class="glyph" style="width:44px;height:44px;color:var(--line-strong)">${icon("report")}</span><h3>Belum ada yang bisa dilaporin</h3><p>Ulangin dulu bugnya di web, terus balik ke sini. Laporannya otomatis diisi dari yang kerekam.</p></div>`;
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
              <h4>Yang dimasukin</h4>
              <label class="opt"><input type="checkbox" data-opt="req"><span>Request<small>Apa yang dikirim (bisa diulang pakai cURL)</small></span></label>
              <label class="opt"><input type="checkbox" data-opt="res"><span>Balasan server<small>Status + isinya</small></span></label>
              <label class="opt"><input type="checkbox" data-opt="con"><span>Error di halaman<small>Yang muncul habis request ini</small></span></label>
              <label class="opt"><input type="checkbox" data-opt="fnd"><span>Hasil cek<small>Kenapa bisa gitu, plus buktinya</small></span></label>
            </div>
            <div>
              <h4>Screenshot</h4>
              <button class="btn block" data-act="shot">${icon("camera")}<span>Jepret layar</span></button>
              <p class="muted" style="font-size:11.5px;margin:6px 0 0">Tab web-nya harus lagi kebuka pas dijepret.</p>
              <div id="rptShot"></div>
            </div>
            <div>
              <h4>Bagikan</h4>
              <div style="display:flex;flex-direction:column;gap:6px">
                <button class="btn primary block" data-act="rpt-copy">${icon("copy")}<span>Salin laporan</span></button>
                <button class="btn block" data-act="rpt-dl">${icon("download")}<span>Download .md</span></button>
              </div>
            </div>
          </aside>
          <section class="preview-pane">
            <div class="preview-head"><b>Contekan laporannya</b><span class="spacer"></span><span class="muted" style="font-size:12px">Tinggal tempel ke Jira, GitHub, atau Linear</span></div>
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
    const hasShot = S.report.shot && current && S.report.shotFor === current.id;
    shot.innerHTML = S.report.shotErr
      ? `<p class="shot err" style="margin:8px 0 0;padding:0;border:0">${esc(S.report.shotErr)}</p>`
      : hasShot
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
    const ctx = {
      pageUrl: (S.data.pages && S.data.pages[e.pageId]) || S.data.pageUrl || "",
      related: A.consoleFor(e, MP.consoles(), MP.entries()),
      findings: MP.findingsFor(e.id)
    };
    return root.MR.buildMarkdown(e, d, ctx, { ...S.report, shot: !!S.report.shot && S.report.shotFor === e.id });
  };

  MP.renderReportPreview = () => {
    const pre = $("#rptPreview");
    if (!pre) return;
    const e = MP.reportEntry();
    if (!e) { pre.textContent = ""; return; }
    const hasDetail = S.detail && S.detail.id === e.id;
    if (!hasDetail) {
      pre.textContent = "Bentar, lagi nyiapin…";
      return;
    }
    pre.textContent = MP.reportMarkdown();
  };

  MP.onReportChange = (ev) => {
    const t = ev.target;
    if (t.id === "rptEntry") {
      MP.select(Number(t.value)); // keeps Request, Error and Report on the same entry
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
    if (a === "rpt-copy" || a === "rpt-dl") {
      const entry = MP.reportEntry();
      if (entry && !(S.detail && S.detail.id === entry.id)) S.detail = await MP.fullEntry(entry);
    }
    if (a === "rpt-copy") {
      const md = MP.reportMarkdown();
      if (!md) return;
      MP.toast((await MP.copy(md)) ? "Laporan kesalin, tinggal tempel!" : "Yah, gagal nyalin");
    } else if (a === "rpt-dl") {
      const md = MP.reportMarkdown();
      if (!md) return;
      const e = MP.reportEntry();
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      download(`meowpector-${e.method}-${e.status ?? "err"}-${stamp}.md`, new Blob([md], { type: "text/markdown" }));
      MP.toast("Laporan kedownload");
    } else if (a === "shot") {
      S.report.shotErr = "";
      const res = await MP.send({ type: "SCREENSHOT", tabId: S.tabId });
      if (res && res.dataUrl) {
        S.report.shot = res.dataUrl;
        S.report.shotFor = MP.reportEntry()?.id ?? null;
        MP.toast("Cekrek! Screenshot diambil");
      } else {
        S.report.shot = null;
        S.report.shotErr = (res && res.error) || "Screenshot-nya gagal.";
      }
      MP.renderReport();
    } else if (a === "shot-dl" && S.report.shot) {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const blob = await (await fetch(S.report.shot)).blob();
      download(`meowpector-screenshot-${stamp}.png`, blob);
    }
  };

})(typeof window !== "undefined" ? window : globalThis);
