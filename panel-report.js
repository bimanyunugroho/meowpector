// Bug report generator. Builds Markdown from captured evidence only: no finding appears
// unless the analyzer produced it from data. Secrets are redacted before they reach the text.
(function (root) {
  "use strict";
  const A = root.MeowAnalyzer;
  const MR = (root.MR = {});

  const SENS_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)$/i;
  const SENS_KEY = /^(access_?token|id_?token|refresh_?token|token|api_?key|apikey|client_?secret|secret|password|passwd|pwd|session_?id)$/i;
  const BODY_LIMIT = 2000;
  const SEV = { critical: "Kritis", warning: "Peringatan", info: "Info" };

  function redact(v) {
    if (Array.isArray(v)) return v.map(redact);
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = SENS_KEY.test(k) ? "[REDACTED]" : redact(x);
      return out;
    }
    return v;
  }

  function redactBody(text) {
    if (text == null) return "";
    try {
      return JSON.stringify(redact(JSON.parse(text)), null, 2);
    } catch (_) {
      return text;
    }
  }

  function pathOf(url) {
    try {
      const u = new URL(url);
      return { path: u.pathname + u.search, full: url };
    } catch (_) {
      return { path: url, full: url };
    }
  }

  function clockFull(ts) {
    return new Date(ts).toLocaleString("id-ID", {
      day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short"
    });
  }

  function confLabel(c) {
    return A.CONF[c] || c;
  }

  // Browser-managed headers add noise and do not change the server's answer, so they stay out of the report.
  const NOISE_HEADER = /^(sec-|user-agent$|accept-encoding$|accept-language$)/i;

  function curl(e) {
    const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
    const parts = [`curl -X ${e.method} ${q(e.url)}`];
    for (const h of e.reqHeaders || []) {
      if (NOISE_HEADER.test(h.name)) continue;
      const v = SENS_HEADER.test(h.name) ? "<REDACTED>" : h.value;
      parts.push(`  -H ${q(`${h.name}: ${v}`)}`);
    }
    if (e.reqBody) parts.push(`  --data-binary ${q(redactBody(e.reqBody).replace(/\n\s*/g, " "))}`);
    return parts.join(" \\\n");
  }

  MR.buildMarkdown = (e, d, ctx, opts) => {
    const src = d || e; // full detail when loaded, otherwise the summary
    const { path } = pathOf(e.url);
    const statusTxt = e.status != null
      ? `${e.status}${e.statusText ? ` ${e.statusText}` : ""}`
      : e.state === "pending" ? "berjalan" : A.isCancelled(e) ? "dibatalkan" : "gagal";
    const redirects = src.redirects || [];
    const lines = [];

    lines.push(`## [API] ${e.method} ${path} → ${statusTxt}`, "");
    lines.push(`- **Halaman:** ${ctx.pageUrl || "—"}`);
    lines.push(`- **Waktu:** ${clockFull(e.startTs)}`);
    lines.push(`- **Endpoint:** \`${e.method} ${A.normalizePath(pathOf(e.url).path.split("?")[0])}\``);
    lines.push(`- **Status:** ${statusTxt}`);
    lines.push(`- **Durasi:** ${e.durationMs != null ? A.fmtMs(e.durationMs) : "—"}`);
    if (redirects.length) {
      lines.push(`- **Redirect:** ${redirects.map((r) => `${r.status} → ${pathOf(r.to).path}`).join(", ")}`);
    }
    lines.push("");

    lines.push("### Langkah reproduksi", "");
    lines.push("1. [isi langkah yang dilakukan di halaman]");
    lines.push("2. [isi langkah berikutnya]", "");
    lines.push("**Hasil diharapkan:** [isi]");
    lines.push(`**Hasil aktual:** status ${statusTxt}${e.error ? `, error: ${e.error}` : ""}.`, "");

    if (opts.req) {
      lines.push("### Request", "");
      if (d) {
        lines.push("```bash", curl(d), "```");
      } else {
        lines.push(`\`${e.method} ${e.url}\``);
        lines.push("_Detail header belum dimuat._");
      }
      lines.push("");
    }

    if (opts.res) {
      lines.push("### Response", "");
      lines.push(`Status: **${statusTxt}**${src.mime ? ` · ${src.mime}` : ""}`, "");
      if (src.resBody != null) {
        const body = redactBody(src.resBody);
        const cut = body.length > BODY_LIMIT;
        lines.push("```json", cut ? body.slice(0, BODY_LIMIT) : body, "```");
        if (cut) lines.push(`_Dipotong: ${body.length - BODY_LIMIT} karakter tidak ditampilkan._`);
      } else if (src.bodySkipped) {
        lines.push("_Body tidak ditangkap (tipe konten tidak didukung atau terlalu besar)._");
      } else {
        lines.push("_Response tidak memiliki body._");
      }
      lines.push("");
    }

    if (opts.con) {
      lines.push("### Console (±60 detik dari request)", "");
      if (ctx.related.length) {
        for (const c of ctx.related) {
          const file = c.source ? c.source.split("/").pop() : "";
          const where = file ? ` (${file}${c.line ? `:${c.line}` : ""})` : "";
          lines.push(`- ${A.clock(c.ts)} · **${c.level}** · ${c.message.split("\n")[0]}${where}`);
        }
      } else {
        lines.push("Tidak ada error console dalam jendela ±60 detik.");
      }
      lines.push("");
    }

    if (opts.fnd) {
      lines.push("### Analisis", "");
      if (ctx.findings.length) {
        for (const f of ctx.findings) {
          lines.push(`**${SEV[f.severity] || f.severity} · ${confLabel(f.confidence)} — ${f.title}**`, "");
          lines.push(f.summary, "");
          if (f.evidence && f.evidence.length) {
            lines.push("Bukti:");
            for (const x of f.evidence) lines.push(`- ${x}`);
            lines.push("");
          }
          if (f.cause) lines.push(`Penyebab: ${f.cause}`, "");
          if (f.action) lines.push(`Langkah: ${f.action}`, "");
        }
      } else {
        lines.push("Tidak ada temuan otomatis untuk request ini.", "");
      }
    }

    if (opts.shot) lines.push("_Screenshot tab terlampir terpisah sebagai PNG._", "");
    lines.push(`---`, `_Dibuat dengan Meowpector · ${clockFull(Date.now())}_`);
    return lines.join("\n");
  };
})(typeof window !== "undefined" ? window : globalThis);
