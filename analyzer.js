// Meowpector analyzer. Pure functions: turns captured requests and JS errors into findings.
// Every finding carries the evidence it was built from, the cause it implies, and how sure the
// cause is. Nothing is reported without a value from the capture behind it.
//
// Confidence of a cause:
//   Pasti        the data states it directly (status, header missing, measured phase, absent key)
//   Kemungkinan  the data points to it, but the code or the server log still has to confirm it
//   Perlu dicek  the data shows the symptom; the cause is not in the capture
(function (root) {
  "use strict";

  const LIMITS = {
    slow: 1000,               // ms: the user feels the delay
    critical: 3000,           // ms: p95 above this is critical
    sizeWarn: 500 * 1024,
    sizeCritical: 2 * 1024 * 1024,
    compressMin: 10 * 1024,
    dupWindow: 1000,          // identical calls within this gap are duplicates
    dupTick: 20,              // closer than this: most likely one event firing twice
    burstCount: 5,            // N+1: distinct IDs on one endpoint...
    burstWindow: 2000,        // ...within this window
    rateWindow: 10000,
    chatty: 10,
    consoleWindow: 3000       // a JS error counts as related to a request finished this recently
  };

  const RANK = { critical: 3, warning: 2, info: 1 };
  const CONF = { sure: "Udah pasti", likely: "Kayaknya iya", check: "Belum pasti" };
  const CATEGORY = {
    server: "Server", auth: "Login", request: "Request", network: "Jaringan",
    performance: "Kecepatan", payload: "Ukuran data", security: "Keamanan", frontend: "Tampilan web", pattern: "Pola"
  };

  const SENSITIVE_PARAM = /^(access_?token|id_?token|refresh_?token|auth_?token|token|api_?key|apikey|client_?secret|secret|password|passwd|pwd|session_?id|sessionid)$/i;
  const TEXTUAL = /json|text|xml|javascript|graphql|csv|html/i;
  const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$|\.(local|localhost|test)$/i;
  const CANCELLED = /abort|cancel/i;
  const ID_SEGMENT = [
    /^\d+$/,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    /^[0-9a-f]{12,}$/i,
    /^[0-9A-HJKMNP-TV-Z]{26}$/,
    /^(?=.*\d)[A-Za-z0-9_-]{16,}$/
  ];
  const isId = (s) => ID_SEGMENT.some((re) => re.test(s));
  // Property names that, when read from undefined, usually mean "the array was expected here".
  const ARRAY_METHODS = new Set(["map", "filter", "forEach", "reduce", "find", "some", "every", "slice", "join", "length", "includes", "push"]);
  const READING = /reading '([^']+)'/;

  // ---------- helpers ----------

  function parseUrl(url) {
    try {
      const u = new URL(url);
      return { origin: u.origin, host: u.host, hostname: u.hostname, path: u.pathname, search: u.search, protocol: u.protocol, params: [...u.searchParams.keys()] };
    } catch (_) {
      return { origin: "", host: "", hostname: "", path: url, search: "", protocol: "", params: [] };
    }
  }

  const normalizePath = (path) => path.split("/").map((seg) => (seg && isId(seg) ? ":id" : seg)).join("/");

  function endpointOf(e) {
    const u = parseUrl(e.url);
    const path = normalizePath(u.path);
    return { key: `${e.method} ${u.host}${path}`, method: e.method, host: u.host, path };
  }

  const isCancelled = (e) => e.state === "error" && CANCELLED.test(e.error || "");
  const isFailed = (e) => (e.state === "error" && !isCancelled(e)) || e.status >= 400;
  const unique = (arr) => [...new Set(arr)];
  const pct = (part, total) => (total > 0 ? Math.round((part / total) * 100) : 0);

  function fmtBytes(b) {
    if (b == null || !Number.isFinite(b)) return "—";
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / 1048576).toFixed(2)} MB`;
  }

  function fmtMs(ms) {
    if (ms == null || !Number.isFinite(ms)) return "—";
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  }

  function clock(ts) {
    const d = new Date(ts);
    const p = (n, w = 2) => String(n).padStart(w, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  }

  const speed = (ms) => (ms == null ? "none" : ms <= 300 ? "fast" : ms <= LIMITS.slow ? "medium" : "slow");

  function percentile(sorted, p) {
    if (!sorted.length) return null;
    const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[i];
  }

  // Largest number of entries (sorted by time) that start within `win` ms of each other.
  function maxInWindow(list, win) {
    let best = 0;
    for (let i = 0; i < list.length; i++) {
      let j = i;
      while (j < list.length && list[j].startTs - list[i].startTs <= win) j++;
      best = Math.max(best, j - i);
    }
    return best;
  }

  // The request that most recently finished before a console event, within the window.
  function precedingRequest(c, list) {
    let best = null;
    for (const e of list) {
      if (e.pageId !== c.pageId || e.endTs == null) continue;
      if (e.endTs <= c.ts && c.ts - e.endTs <= LIMITS.consoleWindow && (!best || e.endTs > best.endTs)) best = e;
    }
    return best;
  }

  // Errors that belong to a request: the ones that fired right after it finished.
  // Detail, Timeline, Error menu and the bug report all use this, so they always agree.
  function consoleFor(entry, consoleList, entries) {
    return consoleList.filter((c) => precedingRequest(c, entries)?.id === entry.id);
  }

  // ---------- secrets: one set of rules for the screen, cURL and the report ----------

  const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
  const isSensitiveKey = (k) => SENSITIVE_PARAM.test(k) || SENSITIVE_PARAM.test((/\[([^\]]*)\]$/.exec(k) || [])[1] || "");

  function redactDeep(v, mask) {
    if (Array.isArray(v)) return v.map((x) => redactDeep(x, mask));
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[k] = isSensitiveKey(k) ? mask : redactDeep(x, mask);
      return out;
    }
    return v;
  }

  const redactUrl = (url) => String(url ?? "").replace(/([?&#])([^=&#?]+)=([^&#]*)/g, (all, sep, k, v) => {
    let name = k;
    try { name = decodeURIComponent(k); } catch (_) { /* keep raw */ }
    return isSensitiveKey(name) ? `${sep}${k}=REDACTED` : all;
  });

  // Handles JSON, form-urlencoded and multipart bodies.
  function redactBody(text, mask = "[REDACTED]") {
    if (text == null) return "";
    const s = String(text);
    try { return JSON.stringify(redactDeep(JSON.parse(s), mask), null, 2); } catch (_) { /* not JSON */ }
    if (/^[^\s=&<{]+=\S*$/.test(s)) {
      return s.split("&").map((pair) => {
        const k = pair.split("=")[0];
        let name = k;
        try { name = decodeURIComponent(k.replace(/\+/g, " ")); } catch (_) { /* keep raw */ }
        return isSensitiveKey(name) ? `${k}=${mask}` : pair;
      }).join("&");
    }
    return s.replace(/(name="([^"]*)"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n)([^\r\n]*)/g,
      (all, head, k) => (isSensitiveKey(k) ? head + mask : all));
  }

  // Browser-managed headers add noise and do not change the server's answer.
  const NOISE_HEADER = /^(:|sec-|user-agent$|accept-encoding$|accept-language$|host$|content-length$|connection$)/i;

  function curl(e) {
    const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
    const parts = [`curl -X ${e.method} ${q(redactUrl(e.url))}`];
    for (const h of e.reqHeaders || []) {
      if (NOISE_HEADER.test(h.name)) continue;
      const v = SENSITIVE_HEADER.test(h.name) ? "<REDACTED>" : redactUrl(h.value);
      parts.push(`  -H ${q(`${h.name}: ${v}`)}`);
    }
    if (e.reqBody) parts.push(`  --data-binary ${q(redactBody(e.reqBody))}`);
    return parts.join(" \\\n");
  }

  // ---------- verdict: "is this OK or not?" ----------

  function verdict(analysis) {
    const { stats, counts, findings } = analysis;
    const top = findings[0] || null;
    const bits = [
      stats.failed && `${stats.failed} request gagal`,
      stats.jsErrors && `${stats.jsErrors} error di halaman`
    ].filter(Boolean).join(" dan ");
    if (!stats.total && !stats.jsErrors) {
      return { level: "empty", icon: "👀", title: "Belum ada yang dicek", text: "Buka atau reload halaman yang mau dites dulu, ya.", top };
    }
    if (stats.failed || stats.jsErrors || counts.critical) {
      return { level: "bad", icon: "❌", title: "Nggak oke nih", text: `${bits ? `Ada ${bits}. ` : ""}${top ? `Cek ini dulu: ${top.title}` : ""}`.trim(), top };
    }
    if (counts.warning) {
      return { level: "warn", icon: "⚠️", title: "Jalan sih, tapi cek dulu", text: `Ada ${counts.warning} hal yang janggal. Mulai dari: ${top.title}`, top };
    }
    if (stats.pending) {
      return { level: "wait", icon: "⏳", title: "Bentar, masih loading", text: `${stats.pending} request belum dibales server.`, top };
    }
    return { level: "ok", icon: "✅", title: "Oke, aman!", text: `${stats.total} request dicek, nggak ada yang rusak.${counts.info ? ` Ada ${counts.info} saran kecil di Ringkasan.` : ""}`, top };
  }

  function verdictFor(e, findings, errors = []) {
    const v = (level, icon, title) => ({ level, icon, title });
    if (e.state === "pending") return v("wait", "⏳", "Masih nunggu balasan");
    if (e.state === "unknown") return v("wait", "❔", "Hasilnya nggak kerekam, coba ulang ya");
    if (isCancelled(e)) return v("warn", "⚠️", "Dibatalin sebelum selesai");
    if (isFailed(e) || findings.some((f) => f.severity === "critical") || errors.some((c) => c.level !== "warn")) return v("bad", "❌", "Nggak oke");
    if (findings.some((f) => f.severity === "warning")) return v("warn", "⚠️", "Jalan, tapi cek dulu");
    return v("ok", "✅", "Oke, aman");
  }

  // ---------- analysis ----------

  function analyze(entries, consoleList = [], opts = {}) {
    const page = parseUrl(opts.pageUrl || "");
    const list = [...entries].sort((a, b) => a.startTs - b.startTs);
    const findings = [];
    const byEntry = new Map();
    const endpoints = [];

    function add(f) {
      const ids = unique(f.entries.map((e) => e.id));
      if (!ids.length && !(f.consoleIds || []).length) return;
      const rec = {
        key: f.key,
        severity: f.severity,
        category: f.category,
        title: f.title,
        label: f.label || "",
        host: f.host || "",
        summary: f.summary,
        evidence: (f.evidence || []).filter(Boolean),
        cause: f.cause,
        confidence: f.confidence,
        action: f.action || "",
        entryIds: ids,
        consoleIds: f.consoleIds || [],
        count: ids.length || f.consoleIds.length
      };
      findings.push(rec);
      for (const id of ids) {
        if (!byEntry.has(id)) byEntry.set(id, []);
        byEntry.get(id).push(rec);
      }
    }

    const groups = new Map();
    for (const e of list) {
      const ep = endpointOf(e);
      if (!groups.has(ep.key)) groups.set(ep.key, { ...ep, entries: [] });
      groups.get(ep.key).entries.push(e);
    }

    for (const g of groups.values()) {
      const all = g.entries;
      const label = `${g.method} ${g.path}`;
      const host = g.host !== page.host ? g.host : "";
      const done = all.filter((e) => e.state === "done");
      const durations = done.map((e) => e.durationMs).filter(Number.isFinite).sort((a, b) => a - b);
      const p50 = percentile(durations, 50);
      const p95 = percentile(durations, 95);
      const row = (e) => `${clock(e.startTs)} · ${e.status ?? "—"} · ${fmtMs(e.durationMs)} (#${e.n})`;
      const ok = all.filter((e) => e.status >= 200 && e.status < 300).length;

      endpoints.push({
        key: g.key, method: g.method, path: g.path, host,
        calls: all.length, errors: all.filter(isFailed).length,
        p50, p95,
        avgSize: done.length ? Math.round(done.reduce((s, e) => s + (e.size || 0), 0) / done.length) : null,
        lastId: all[all.length - 1].id
      });

      // 5xx: the response message and the request body show whether a field the server rejects was sent as null.
      const s5 = all.filter((e) => e.status >= 500);
      if (s5.length) {
        const s = s5[0];
        const msg = (s.digest && s.digest.errMsg) || "";
        const nulls = ((s.digest && s.digest.reqNullKeys) || []).filter((k) => msg.toLowerCase().includes(k.toLowerCase()));
        const trace = s.digest && s.digest.traceId;
        const cause = nulls.length
          ? `Server ngeluh soal "${nulls[0]}", padahal yang dikirim ${nulls.map((k) => `"${k}": null`).join(", ")} (kosong). Kayaknya field itu wajib diisi. Isi nilainya, atau minta backend ubah aturannya.`
          : msg
            ? "Masalahnya di server. Cocokin pesan di atas sama log backend di jam yang sama."
            : "Server-nya error tapi nggak bilang kenapa. Cek log backend di jam yang sama.";
        add({
          key: `server|${g.key}`, severity: "critical", category: CATEGORY.server,
          title: "Server lagi error (5xx)", label, host,
          summary: `${s5.length} dari ${all.length} request ke ${label} gagal, server balas ${unique(s5.map((e) => e.status)).join(", ")}.`,
          evidence: [
            ...s5.slice(0, 3).map(row),
            msg && `Pesan server: "${msg}"`,
            trace && `Trace ID: ${trace}`,
            nulls.length && `Request body: ${nulls.map((k) => `${k} = null`).join(", ")}`
          ],
          cause,
          confidence: nulls.length ? CONF.likely : msg ? CONF.likely : CONF.check,
          action: "Kasih jam kejadian (dan Trace ID kalau ada) ke dev backend.",
          entries: s5
        });
      }

      // 401/403: the request either carried no credentials, or carried an expired/rejected one.
      const s401 = all.filter((e) => e.status === 401 || e.status === 403);
      if (s401.length) {
        const s = s401[0];
        const msg = (s.digest && s.digest.errMsg) || "";
        const expired = /expir|kedaluwarsa|kadaluarsa/i.test(msg);
        let cause;
        let confidence;
        if (!s.auth && !s.cookie) {
          cause = "Request-nya pergi tanpa \"tiket masuk\" (nggak ada Authorization atau Cookie). Mungkin belum login, atau token belum siap pas request jalan.";
          confidence = CONF.sure;
        } else if (expired) {
          cause = "Token-nya udah expired (basi). Cek refresh token-nya jalan atau nggak, dan request-nya diulang atau nggak.";
          confidence = CONF.sure;
        } else {
          cause = "Udah bawa tiket, tapi ditolak. Mungkin akun ini emang nggak punya akses ke sini. Cek role atau permission-nya.";
          confidence = CONF.likely;
        }
        add({
          key: `auth|${g.key}`, severity: "warning", category: CATEGORY.auth,
          title: "Ditolak: urusan login/akses", label, host,
          summary: `${s401.length} request ke ${label} ditolak server (${unique(s401.map((e) => e.status)).join(", ")}).`,
          evidence: [
            ...s401.slice(0, 3).map(row),
            `Authorization: ${s.auth ? "ada" : "tidak ada"} · Cookie: ${s.cookie ? "ada" : "tidak ada"}`,
            msg && `Pesan server: "${msg}"`
          ],
          cause, confidence,
          action: "Coba login ulang. Masih ditolak? Cek tab Header di detail request.",
          entries: s401
        });
      }

      // 404: if the same endpoint works for other IDs, the route is right and this ID is the problem.
      const s404 = all.filter((e) => e.status === 404 || e.status === 410);
      if (s404.length) {
        const ids = unique(s404.flatMap((e) => parseUrl(e.url).path.split("/").filter(isId)));
        const cause = ok > 0
          ? `Alamatnya bener (${ok} request lain berhasil), tapi data yang diminta nggak ada. Mungkin udah dihapus, atau ID-nya dari environment lain.`
          : "Semua request ke alamat ini 404. Cek lagi URL-nya, versi API, sama route di backend.";
        add({
          key: `notfound|${g.key}`, severity: "warning", category: CATEGORY.request,
          title: "Datanya nggak ketemu (404)", label, host,
          summary: `${s404.length} dari ${all.length} request ke ${label} dibales "nggak ada" (404).`,
          evidence: [
            ...s404.slice(0, 3).map(row),
            ids.length && `ID yang nggak ketemu: ${ids.slice(0, 3).join(", ")}`,
            `Request ke alamat ini yang berhasil: ${ok}`
          ],
          cause,
          confidence: ok > 0 ? CONF.likely : CONF.sure,
          action: "Samain ID di URL sama data yang muncul di layar.",
          entries: s404
        });
      }

      // 400/422: the server names the fields it rejected. Null fields from the request are called out.
      const s422 = all.filter((e) => e.status === 400 || e.status === 422);
      if (s422.length) {
        const fields = unique(s422.flatMap((e) => (e.digest && e.digest.errorKeys) || []));
        const reqNulls = unique(s422.flatMap((e) => (e.digest && e.digest.reqNullKeys) || []));
        const nulls = fields.filter((f) => reqNulls.includes(f));
        const msg = (s422[0].digest && s422[0].digest.errMsg) || "";
        const cause = nulls.length
          ? `Field ${nulls.join(", ")} dikirim kosong (null), jadi ditolak. Isi nilainya, atau jangan dikirim kalau emang boleh.`
          : fields.length
            ? `Server nggak terima isi field ${fields.join(", ")}. Cek nilainya di tab Dikirim.`
            : "Server nolak datanya tapi nggak bilang field mana. Cocokin sama dokumentasi API.";
        add({
          key: `validation|${g.key}`, severity: "warning", category: CATEGORY.request,
          title: "Data yang dikirim ditolak (400/422)", label, host,
          summary: `${s422.length} dari ${all.length} request ke ${label} ditolak karena isinya.`,
          evidence: [
            ...s422.slice(0, 3).map(row),
            fields.length && `Field yang ditolak: ${fields.join(", ")}`,
            nulls.length && `Dikirim kosong (null): ${nulls.join(", ")}`,
            msg && `Pesan server: "${msg}"`
          ],
          cause,
          confidence: nulls.length || fields.length ? CONF.sure : CONF.check,
          action: "Bandingin data yang dikirim sama aturan validasi di backend.",
          entries: s422
        });
      }

      // 429: how many calls landed inside the rate window, and what the server asked for.
      const s429 = all.filter((e) => e.status === 429);
      if (s429.length) {
        const burst = maxInWindow(all, LIMITS.rateWindow);
        const retry = s429.find((e) => e.retryAfter);
        add({
          key: `ratelimit|${g.key}`, severity: "warning", category: CATEGORY.request,
          title: "Kebanyakan request (429)", label, host,
          summary: `${s429.length} request ke ${label} disuruh sabar sama server.`,
          evidence: [
            ...s429.slice(0, 3).map(row),
            `Puncak: ${burst} request dalam ${LIMITS.rateWindow / 1000} detik`,
            retry && `Retry-After: ${retry.retryAfter}`
          ],
          cause: `Alamat ini dipanggil ${burst} kali dalam ${LIMITS.rateWindow / 1000} detik, kebanyakan buat server. Kasih jeda (debounce) atau jangan keseringan ngecek.`,
          confidence: CONF.sure,
          action: "Tunggu dulu sesuai Retry-After sebelum coba lagi.",
          entries: s429
        });
      }

      // No response at all: the browser's error string is the strongest clue.
      const net = all.filter((e) => e.state === "error" && !isCancelled(e));
      if (net.length) {
        const err = (net[0].error || "").toUpperCase();
        const crossOrigin = !!page.origin && parseUrl(net[0].url).origin !== page.origin;
        let cause;
        let confidence = CONF.sure;
        if (/CONNECTION_REFUSED/.test(err)) cause = "Server-nya nggak mau diajak ngobrol. Mungkin lagi mati, atau port-nya salah.";
        else if (/NAME_NOT_RESOLVED/.test(err)) cause = "Nama domainnya nggak ketemu (DNS). Cek ejaan domain-nya.";
        else if (/CERT|SSL/.test(err)) cause = "Sertifikat HTTPS-nya bermasalah: expired atau nggak cocok sama domain.";
        else if (/INTERNET_DISCONNECTED|NETWORK_CHANGED/.test(err)) cause = "Internetnya putus atau ganti jaringan pas request jalan.";
        else if (/ERR_FAILED/.test(err) && crossOrigin) {
          cause = "Kayaknya keblokir CORS (server belum ngizinin web ini). Chrome nggak ngasih detailnya, jadi minta backend cek Access-Control-Allow-Origin.";
          confidence = CONF.likely;
        } else {
          cause = "Request-nya nggak dibales sama sekali. Cek log server sama menu Error.";
          confidence = CONF.check;
        }
        add({
          key: `network|${g.key}`, severity: "critical", category: CATEGORY.network,
          title: "Nggak ada balasan sama sekali", label, host,
          summary: `${net.length} dari ${all.length} request ke ${label} gagal sebelum dibales server.`,
          evidence: [
            `Kata browser: ${unique(net.map((e) => e.error)).join(", ")}`,
            crossOrigin ? `Beda alamat: halaman ${page.origin}, request ke ${parseUrl(net[0].url).origin}` : "Alamatnya sama dengan halaman",
            ...net.slice(0, 2).map(row)
          ],
          cause, confidence,
          action: "Cek URL-nya, terus coba ulang pakai tombol cURL di detail request.",
          entries: net
        });
      }

      // Slow: the phases tell whether the server or the transfer is the cost.
      if (p95 != null && p95 > LIMITS.slow) {
        const slow = done.filter((e) => e.durationMs > LIMITS.slow);
        const worst = done.reduce((a, b) => (b.durationMs > a.durationMs ? b : a));
        const total = worst.durationMs;
        const ttfb = worst.ttfbMs;
        const dl = worst.downloadMs;
        const size = worst.size;
        let cause;
        let confidence;
        if (ttfb != null && ttfb >= 0.6 * total) {
          cause = "Lamanya di server yang lagi \"mikir\", bukan di kirim datanya. Kemungkinan query database lambat atau nungguin service lain.";
          confidence = CONF.likely;
        } else if (dl != null && dl >= 0.4 * total && size > LIMITS.sizeWarn) {
          cause = `Lamanya gara-gara download data ${fmtBytes(size)}. Kirim seperlunya aja, pakai pagination, atau nyalain kompresi.`;
          confidence = CONF.sure;
        } else if (ttfb != null) {
          cause = "Server-nya cepet, tapi totalnya tetep lama. Mungkin di jaringan atau redirect-nya.";
          confidence = CONF.check;
        } else {
          cause = "Rincian waktunya nggak kerekam. Coba ulang sambil buka tab Network di DevTools.";
          confidence = CONF.check;
        }
        add({
          key: `slow|${g.key}`, severity: p95 > LIMITS.critical ? "critical" : "warning", category: CATEGORY.performance,
          title: "Lemot", label, host,
          summary: `${slow.length} dari ${durations.length} request ke ${label} makan waktu lebih dari 1 detik.`,
          evidence: [
            `Paling lama #${worst.n}: total ${fmtMs(total)}`,
            ttfb != null && `Nunggu server: ${fmtMs(ttfb)} (${pct(ttfb, total)}% dari total)`,
            dl != null && `Download data: ${fmtMs(dl)} untuk ${fmtBytes(size)}`,
            p50 != null && `Biasanya (nilai tengah): ${fmtMs(p50)}`
          ],
          cause, confidence,
          action: "Buka tab Waktu di detail request buat lihat lamanya di bagian mana.",
          entries: slow
        });
      }

      // Duplicates: identical request fired again within the window.
      const last = new Map();
      const pairs = [];
      for (const e of all) {
        if (e.state === "pending") continue;
        const key = `${e.url}|${e.bodyKey || ""}`;
        const prev = last.get(key);
        if (prev && e.startTs - prev.startTs <= LIMITS.dupWindow) pairs.push([prev, e, Math.round(e.startTs - prev.startTs)]);
        last.set(key, e);
      }
      if (pairs.length) {
        const gaps = pairs.map((p) => p[2]);
        const min = Math.min(...gaps);
        const max = Math.max(...gaps);
        const cause = min < LIMITS.dupTick
          ? `Kekirim dobel cuma beda ${min} ms. Biasanya tombol kepencet dua kali, atau ada dua kode yang manggil API yang sama.`
          : `Diulang lagi setelah ${min}–${max} ms. Mungkin komponennya render ulang (cek useEffect), atau datanya bisa disimpan di cache.`;
        add({
          key: `duplicate|${g.key}`, severity: "warning", category: CATEGORY.request,
          title: "Kekirim dobel", label, host,
          summary: `${pairs.length} pasang request kembar ke ${label} dalam ${LIMITS.dupWindow / 1000} detik.`,
          evidence: [
            ...pairs.slice(0, 3).map(([a, b, gap]) => `#${a.n} → #${b.n}: jarak ${gap} ms`),
            `Isi yang dikirim sama: ${pairs.some((p) => p[0].bodyKey) ? "iya" : "emang nggak ngirim data"}`
          ],
          cause,
          confidence: CONF.likely,
          action: "Pastiin satu aksi cuma ngirim satu request.",
          entries: pairs.flatMap((p) => [p[0], p[1]])
        });
      }

      // N+1: one call per ID, in a short burst, on a templated endpoint.
      if (g.path.includes(":id")) {
        let best = [];
        for (let hi = 0; hi < all.length; hi++) {
          let lo = 0;
          while (all[hi].startTs - all[lo].startTs > LIMITS.burstWindow) lo++;
          const win = all.slice(lo, hi + 1);
          const distinct = unique(win.map((e) => e.url));
          if (distinct.length >= LIMITS.burstCount && win.length > best.length) best = win;
        }
        if (best.length) {
          const ids = unique(best.flatMap((e) => parseUrl(e.url).path.split("/").filter(isId)));
          const span = best[best.length - 1].startTs - best[0].startTs;
          add({
            key: `nplusone|${g.key}`, severity: "warning", category: CATEGORY.pattern,
            title: "Dipanggil satu-satu (N+1)", label, host,
            summary: `${unique(best.map((e) => e.url)).length} data diambil satu-satu dalam ${Math.round(span)} ms.`,
            evidence: [
              `ID: ${ids.slice(0, 6).join(", ")}${ids.length > 6 ? ` (+${ids.length - 6})` : ""}`,
              `${best.length} request dalam ${Math.round(span)} ms, semuanya ${g.method}`
            ],
            cause: "Kayaknya ada loop yang manggil API per item. Lebih enak diambil sekaligus, misalnya ?ids=1,2,3.",
            confidence: CONF.likely,
            action: "Minta dev cek loop-nya, ganti jadi satu request aja.",
            entries: best
          });
        }
      }

      // Payload size and what is inside it.
      const big = done.filter((e) => e.size > LIMITS.sizeWarn);
      if (big.length) {
        const worst = big.reduce((a, b) => (b.size > a.size ? b : a));
        const arr = worst.digest && worst.digest.arrays && worst.digest.arrays.length
          ? worst.digest.arrays.reduce((a, b) => (b.len > a.len ? b : a))
          : null;
        add({
          key: `size|${g.key}`, severity: worst.size > LIMITS.sizeCritical ? "critical" : "warning", category: CATEGORY.payload,
          title: "Balasannya kegedean", label, host,
          summary: `${big.length} balasan dari ${label} lebih dari ${fmtBytes(LIMITS.sizeWarn)}. Paling gede ${fmtBytes(worst.size)}.`,
          evidence: [
            `#${worst.n}: ${fmtBytes(worst.size)} dalam ${fmtMs(worst.durationMs)}`,
            arr && `Daftar terpanjang: ${arr.path} isinya ${arr.len} item`
          ],
          cause: arr && arr.len >= 100
            ? `${arr.len} item dikirim sekaligus. Kayaknya belum ada pagination.`
            : "Mungkin ada data yang dikirim padahal nggak dipakai. Cek lagi field-nya.",
          confidence: arr && arr.len >= 100 ? CONF.likely : CONF.check,
          action: "Bagi per halaman (pagination) atau kirim yang perlu aja.",
          entries: big
        });
      }

      // Compression: textual response, not from cache, sent without Content-Encoding.
      const raw = done.filter((e) => !e.fromCache && e.size >= LIMITS.compressMin && !e.encoding && TEXTUAL.test(e.mime || ""));
      if (raw.length) {
        add({
          key: `compress|${g.key}`, severity: "info", category: CATEGORY.payload,
          title: "Belum dikompres", label, host,
          summary: `${raw.length} balasan dari ${label} dikirim mentah, belum dikecilin.`,
          evidence: raw.slice(0, 3).map((e) => `#${e.n}: ${fmtBytes(e.size)} · ${e.mime}`),
          cause: "Nggak ada header Content-Encoding, jadi datanya dikirim ukuran penuh.",
          confidence: CONF.sure,
          action: "Nyalain gzip atau brotli di server/CDN.",
          entries: raw
        });
      }

      // Security: tokens in the query string end up in logs and history.
      const leaks = all.filter((e) => parseUrl(e.url).params.some((k) => SENSITIVE_PARAM.test(k)));
      if (leaks.length) {
        const names = unique(leaks.flatMap((e) => parseUrl(e.url).params.filter((k) => SENSITIVE_PARAM.test(k))));
        add({
          key: `sensitive|${g.key}`, severity: "warning", category: CATEGORY.security,
          title: "Data rahasia nongol di URL", label, host,
          summary: `${names.join(", ")} dikirim lewat URL, keliatan jelas.`,
          evidence: [`${leaks.length} request bawa parameter itu`],
          cause: "Apa pun di URL bisa kesimpen di log server dan riwayat browser.",
          confidence: CONF.sure,
          action: "Pindahin ke header Authorization atau body request.",
          entries: leaks
        });
      }

      const insecure = all.filter((e) => { const u = parseUrl(e.url); return u.protocol === "http:" && !LOCAL_HOST.test(u.hostname); });
      if (insecure.length) {
        add({
          key: `insecure|${g.key}`, severity: "warning", category: CATEGORY.security,
          title: "Belum pakai HTTPS", label, host,
          summary: `${insecure.length} request ke ${label} masih pakai HTTP.`,
          evidence: [parseUrl(insecure[0].url).origin],
          cause: "Datanya lewat tanpa dikunci, bisa diintip orang.",
          confidence: CONF.sure,
          action: "Pakai HTTPS buat semua selain localhost.",
          entries: insecure
        });
      }

      if (all.length >= LIMITS.chatty && !pairs.length && !s429.length) {
        add({
          key: `chatty|${g.key}`, severity: "info", category: CATEGORY.pattern,
          title: "Sering banget dipanggil", label, host,
          summary: `${label} dipanggil ${all.length} kali.`,
          evidence: [`${all.length} request, biasanya ${fmtMs(p50)}`],
          cause: "Mungkin datanya bisa diambil sekali aja terus disimpen.",
          confidence: CONF.check,
          action: "Cek emang perlu dipanggil berulang atau nggak.",
          entries: all
        });
      }
    }

    // ---------- frontend: JS errors correlated with the request that came right before ----------

    const errorsOnly = consoleList.filter((c) => c.level !== "warn");
    const byMessage = new Map();
    for (const c of errorsOnly) {
      const key = c.message.slice(0, 120);
      if (!byMessage.has(key)) byMessage.set(key, []);
      byMessage.get(key).push(c);
    }

    for (const [key, events] of byMessage) {
      // Explain the group with an occurrence that has a request before it, and link every such request.
      const c = events.find((x) => precedingRequest(x, list)) || events[0];
      const e = precedingRequest(c, list);
      const linked = unique(events.map((x) => precedingRequest(x, list)).filter(Boolean));
      const gap = e ? Math.round(c.ts - e.endTs) : null;
      const dg = (e && e.digest) || {};
      const prop = (READING.exec(c.message) || [])[1] || null;
      const severity = c.level === "error" ? "warning" : "critical";
      const evidence = [
        `${events.length}× · pertama jam ${clock(events[0].ts)}${c.source ? ` · ${c.source}${c.line ? `:${c.line}` : ""}` : ""}`
      ];
      let cause = "Nggak ada request API dalam 3 detik sebelumnya, jadi kayaknya murni dari kode web-nya.";
      let confidence = CONF.check;

      if (e) {
        evidence.push(`Muncul ${gap} ms setelah ${e.method} ${parseUrl(e.url).path} → ${e.status || "gagal"} (#${e.n})`);
        if (!e.digest || !dg.isJson) {
          evidence.push("Isi balasannya nggak kerekam, jadi belum bisa dicek");
          cause = e.status >= 500
            ? `Server balas ${e.status}, tapi web-nya nggak siap. Data kosong tetep dibaca. Perlu ditambahin penanganan error.`
            : "Error muncul habis request ini selesai. Cek kode yang pakai hasilnya.";
          confidence = CONF.likely;
        } else if (prop && ARRAY_METHODS.has(prop)) {
          const arrays = dg.arrays || [];
          evidence.push(arrays.length
            ? `Daftar di balasan: ${arrays.map((a) => `${a.path} (${a.len} item)`).join(", ")}`
            : "Nggak ada daftar (array) di balasan");
          cause = arrays.length
            ? `Web-nya mau pakai ${prop}, tapi datanya undefined. Cocokin path di kode sama daftar di atas, mungkin salah alamat atau datanya belum siap.`
            : "Web-nya ngarep dapet daftar, tapi server nggak ngirim. Frontend sama backend belum sepakat.";
          confidence = CONF.likely;
        } else if (prop) {
          const present = (dg.keys || []).includes(prop);
          evidence.push(`Field '${prop}' ${present ? "ada" : "nggak ada"} di balasan (${(dg.keys || []).length} field dicek)`);
          if (!present) {
            cause = `Kode nyari field '${prop}', tapi server nggak ngirim itu. Cek nama field atau bungkusnya (data, props).`;
            confidence = CONF.likely;
          } else {
            cause = "Field-nya ada, tapi masih undefined pas dibaca. Mungkin kebaca sebelum datanya siap.";
            confidence = CONF.check;
          }
        }
      }

      add({
        key: `frontend|${key}`, severity, category: CATEGORY.frontend,
        title: `Error di halaman: ${key.length > 70 ? `${key.slice(0, 70)}…` : key}`,
        summary: `${events.length} error JavaScript${e ? `, muncul ${gap} ms setelah request ${e.method} ${parseUrl(e.url).path}` : ""}.`,
        evidence,
        cause, confidence,
        action: "Buka menu Error, klik pesannya buat lihat baris kodenya.",
        entries: linked,
        consoleIds: events.map((x) => x.id)
      });
    }

    findings.sort((a, b) => RANK[b.severity] - RANK[a.severity] || b.count - a.count);

    const settled = list.filter((e) => e.state !== "pending" && !isCancelled(e));
    const durations = list.filter((e) => e.state === "done").map((e) => e.durationMs).filter(Number.isFinite).sort((a, b) => a - b);
    const failed = settled.filter(isFailed).length;

    return {
      stats: {
        total: list.length,
        pending: list.filter((e) => e.state === "pending").length,
        failed,
        errorRate: settled.length ? failed / settled.length : 0,
        p50: percentile(durations, 50),
        p95: percentile(durations, 95),
        bytes: list.reduce((s, e) => s + (Number.isFinite(e.size) ? e.size : 0), 0),
        jsErrors: errorsOnly.length
      },
      counts: {
        critical: findings.filter((f) => f.severity === "critical").length,
        warning: findings.filter((f) => f.severity === "warning").length,
        info: findings.filter((f) => f.severity === "info").length
      },
      findings,
      byEntry,
      endpoints: endpoints.sort((a, b) => b.calls - a.calls || (b.p95 || 0) - (a.p95 || 0))
    };
  }

  root.MeowAnalyzer = {
    analyze, precedingRequest, consoleFor, parseUrl, normalizePath,
    verdict, verdictFor, curl, redactUrl, redactBody, isSensitiveKey, SENSITIVE_HEADER,
    fmtBytes, fmtMs, clock, speed, isFailed, isCancelled, LIMITS, CATEGORY, CONF
  };
})(typeof window !== "undefined" ? window : globalThis);
