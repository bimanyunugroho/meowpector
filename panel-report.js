// Bug report generator. Builds Markdown from captured evidence only: no finding appears
// unless the analyzer produced it from data. Secrets are redacted before they reach the text.
(function (root) {
  "use strict";
  const A = root.MeowAnalyzer;
  const MR = (root.MR = {});

  const BODY_LIMIT = 2000;
  const SEV = { critical: "Parah", warning: "Cek dulu", info: "Saran" };

  function pathOf(url) {
    try {
      const u = new URL(url);
      return u.pathname + u.search;
    } catch (_) {
      return url;
    }
  }

  function clockFull(ts) {
    return new Date(ts).toLocaleString("id-ID", {
      day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short"
    });
  }

  MR.buildMarkdown = (e, d, ctx, opts) => {
    const src = d || e; // full detail when loaded, otherwise the summary
    const url = A.redactUrl(e.url);
    const path = pathOf(url);
    const page = ctx.pageUrl ? A.redactUrl(ctx.pageUrl) : "";
    const statusTxt = A.isCancelled(e) ? "dibatalin"
      : e.status ? `${e.status}${e.statusText ? ` ${e.statusText}` : ""}`
      : e.state === "pending" ? "masih loading" : "gagal";
    const redirects = src.redirects || [];
    const verdict = A.verdictFor(e, ctx.findings, ctx.related);
    const lines = [];

    lines.push(`## [API] ${e.method} ${path} → ${statusTxt}`, "");
    lines.push(`**Kesimpulan:** ${verdict.icon} ${verdict.title}`, "");
    lines.push(`- **Halaman:** ${page || "—"}`);
    lines.push(`- **Kapan:** ${clockFull(e.startTs)}`);
    lines.push(`- **Endpoint:** \`${e.method} ${A.normalizePath(path.split("?")[0])}\``);
    lines.push(`- **Status:** ${statusTxt}`);
    lines.push(`- **Lama:** ${e.durationMs != null ? A.fmtMs(e.durationMs) : "—"}`);
    if (redirects.length) {
      lines.push(`- **Redirect:** ${redirects.map((r) => `${r.status} → ${pathOf(A.redactUrl(r.to))}`).join(", ")}`);
    }
    lines.push("");

    lines.push("### Cara ngulang bugnya", "");
    lines.push(`1. Buka ${page || "[halamannya]"}`);
    lines.push("2. [tulis apa yang diklik / diisi]", "");
    lines.push("**Harusnya:** [tulis yang seharusnya terjadi]");
    lines.push(`**Yang kejadian:** status ${statusTxt}${e.error ? `, error: ${e.error}` : ""}.`, "");

    if (opts.req) {
      lines.push("### Request", "");
      if (d) lines.push("```bash", A.curl(d), "```");
      else lines.push(`\`${e.method} ${url}\``);
      lines.push("");
    }

    if (opts.res) {
      lines.push("### Balasan server", "");
      lines.push(`Status: **${statusTxt}**${src.mime ? ` · ${src.mime}` : ""}`, "");
      if (src.resBody) {
        const body = A.redactBody(src.resBody);
        const cut = body.length > BODY_LIMIT;
        lines.push("```json", cut ? body.slice(0, BODY_LIMIT) : body, "```");
        if (cut) lines.push(`_Dipotong, masih ada ${body.length - BODY_LIMIT} karakter lagi._`);
      } else if (src.bodySkipped) {
        lines.push("_Isinya nggak direkam (file/stream atau kegedean)._");
      } else {
        lines.push("_Nggak ada isi balasan yang kerekam._");
      }
      lines.push("");
    }

    if (opts.con) {
      lines.push("### Error di halaman (muncul habis request ini)", "");
      if (ctx.related.length) {
        for (const c of ctx.related) {
          const file = c.source ? c.source.split("/").pop() : "";
          const where = file ? ` (${file}${c.line ? `:${c.line}` : ""})` : "";
          lines.push(`- ${A.clock(c.ts)} · **${c.level}** · ${c.message.split("\n")[0]}${where}`);
        }
      } else {
        lines.push("Nggak ada.");
      }
      lines.push("");
    }

    if (opts.fnd) {
      lines.push("### Hasil cek", "");
      if (ctx.findings.length) {
        for (const f of ctx.findings) {
          lines.push(`**${SEV[f.severity] || f.severity} — ${f.title}** (${f.confidence})`, "");
          lines.push(f.summary, "");
          if (f.evidence && f.evidence.length) {
            lines.push("Buktinya:");
            for (const x of f.evidence) lines.push(`- ${x}`);
            lines.push("");
          }
          if (f.cause) lines.push(`Kenapa: ${f.cause}`, "");
          if (f.action) lines.push(`Coba ini: ${f.action}`, "");
        }
      } else {
        lines.push("Nggak ada temuan otomatis buat request ini.", "");
      }
    }

    if (opts.shot) lines.push("_Screenshot-nya dilampirin terpisah (PNG)._", "");
    lines.push(`---`, `_Dibikin pakai Meowpector · ${clockFull(Date.now())}_`);
    return lines.join("\n");
  };
})(typeof window !== "undefined" ? window : globalThis);
