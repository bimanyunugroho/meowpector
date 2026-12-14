// Meowpector analyzer: turns captured requests into stats, per-endpoint metrics
// and grouped findings. Pure functions, no DOM access.
(function (root) {
  "use strict";

  const LIMITS = {
    fast: 300,              // ms, interactive API target
    slow: 1000,             // ms, user clearly feels the delay
    critical: 3000,         // ms, p95 above this is critical
    sizeWarn: 500 * 1024,   // bytes
    sizeCritical: 2 * 1024 * 1024,
    compressMin: 10 * 1024, // textual responses above this should be gzip/br
    dupWindow: 1000,        // identical calls within this gap are duplicates
    burstCount: 5,          // N+1: distinct ids on one endpoint...
    burstWindow: 2000,      // ...within this window
    chatty: 10              // calls per endpoint worth a look
  };

  const RANK = { critical: 3, warning: 2, info: 1 };

  const SENSITIVE_PARAM = /^(access_?token|id_?token|refresh_?token|auth_?token|token|api_?key|apikey|client_?secret|secret|password|passwd|pwd|session_?id|sessionid)$/i;
  const TEXTUAL = /json|text|xml|javascript|graphql|csv|html/i;
  const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$|\.(local|localhost|test)$/i;
  const CANCELLED = /abort|cancel|NS_BINDING_ABORTED/i;
  const ID_SEGMENT = [
    /^\d+$/,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    /^[0-9a-f]{12,}$/i,
    /^[0-9A-HJKMNP-TV-Z]{26}$/,
    /^(?=.*\d)[A-Za-z0-9_-]{16,}$/
  ];

  const FIX = {
    server: "Cek log backend pada timestamp request ini, lalu reproduksi dengan cURL. Pastikan payload sesuai kontrak API dan error ditangani tanpa melempar 500.",
    auth: "Token tidak ada, kedaluwarsa, atau tidak punya akses. Cek header Authorization/cookie, alur refresh token, dan role user yang dipakai.",
    notFound: "Path atau ID tidak ditemukan. Cek base URL per environment, versi API, dan apakah resource sudah dihapus.",
    validation: "Server menolak payload. Bandingkan body dengan skema API, cek field wajib, tipe data, dan format tanggal.",
    rateLimit: "Terlalu banyak request. Patuhi header Retry-After, tambahkan debounce atau backoff, dan kurangi polling.",
    client: "Request ditolak oleh server. Cek method, header, dan parameter terhadap dokumentasi API.",
    network: "Tidak ada response sama sekali. Cek CORS (lihat Console), DNS, sertifikat TLS, dan apakah server bisa dijangkau dari jaringan ini.",
    cancelled: "Banyak request dibatalkan sebelum selesai. Wajar saat pindah halaman, tapi jika sering terjadi cek race condition, debounce input, dan AbortController.",
    slow: "Profiling endpoint di backend: cek query dan index database, N+1 di ORM, dan panggilan ke service lain. Pertimbangkan cache atau pagination. Target p95 ≤ 1 s, idealnya ≤ 300 ms.",
    big: "Kurangi payload: pagination, pilih field yang diperlukan saja, dan hindari mengirim data yang tidak ditampilkan.",
    compress: "Aktifkan kompresi gzip atau brotli di server/CDN untuk response teks. Biasanya memangkas 70–90% ukuran transfer.",
    duplicate: "Request identik terkirim berulang dalam waktu singkat. Biasanya efek render ulang, useEffect tanpa dependency yang tepat, atau React StrictMode. Deduplikasi dengan cache data (React Query, SWR) atau simpan promise yang sedang berjalan.",
    nPlusOne: "Satu request per item dalam daftar (pola N+1). Ganti dengan endpoint batch, misalnya ?ids=1,2,3, atau sertakan relasi di response list.",
    chatty: "Endpoint ini sering dipanggil di satu halaman. Cek apakah datanya bisa di-cache, digabung, atau interval polling diperpanjang.",
    sensitive: "Data rahasia di query string ikut tercatat di log server, history browser, dan header Referer. Pindahkan ke header Authorization atau body request.",
    insecure: "Request dikirim lewat HTTP tanpa enkripsi. Gunakan HTTPS untuk semua endpoint di luar localhost."
  };

  // ---------- helpers ----------

  function parseUrl(url) {
    try {
      const u = new URL(url);
      return { origin: u.origin, host: u.host, hostname: u.hostname, path: u.pathname, search: u.search, protocol: u.protocol, params: [...u.searchParams.keys()] };
    } catch (_) {
      return { origin: "", host: "", hostname: "", path: url, search: "", protocol: "", params: [] };
    }
  }

  function normalizePath(path) {
    return path.split("/").map((seg) => (seg && ID_SEGMENT.some((re) => re.test(seg)) ? ":id" : seg)).join("/");
  }

  function endpointOf(e) {
    const u = parseUrl(e.url);
    const path = normalizePath(u.path);
    return { key: `${e.method} ${u.host}${path}`, method: e.method, host: u.host, path };
  }

  function percentile(sorted, p) {
    if (!sorted.length) return null;
    const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[i];
  }

  const isCancelled = (e) => e.state === "error" && CANCELLED.test(e.error || "");
  const isFailed = (e) => (e.state === "error" && !isCancelled(e)) || e.status >= 400;
  const unique = (arr) => [...new Set(arr)];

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

  const speed = (ms) => (ms == null ? "none" : ms <= LIMITS.fast ? "fast" : ms <= LIMITS.slow ? "medium" : "slow");

  // ---------- analysis ----------

  function analyze(entries, opts = {}) {
    const pageHost = parseUrl(opts.pageUrl || "").host;
    const findings = [];
    const byEntry = new Map();
    const groups = new Map();

    for (const e of entries) {
      const ep = endpointOf(e);
      if (!groups.has(ep.key)) groups.set(ep.key, { ...ep, entries: [] });
      groups.get(ep.key).entries.push(e);
    }

    function add(type, severity, title, group, list, detail, fix) {
      if (!list.length) return;
      const f = {
        id: `${type}|${group.key}|${title}`,
        type, severity, title, detail, fix,
        endpoint: group.key,
        label: `${group.method} ${group.path}`,
        host: group.host !== pageHost ? group.host : "",
        count: list.length,
        entryIds: list.map((e) => e.id)
      };
      findings.push(f);
      for (const e of list) {
        if (!byEntry.has(e.id)) byEntry.set(e.id, []);
        byEntry.get(e.id).push(f);
      }
    }

    const endpoints = [];

    for (const g of groups.values()) {
      const list = g.entries;
      const done = list.filter((e) => e.state === "done");
      const durations = done.map((e) => e.durationMs).filter(Number.isFinite).sort((a, b) => a - b);
      const sizes = done.map((e) => e.size).filter(Number.isFinite);
      const p95 = percentile(durations, 95);

      endpoints.push({
        key: g.key, method: g.method, path: g.path,
        host: g.host !== pageHost ? g.host : "",
        calls: list.length,
        errors: list.filter(isFailed).length,
        p50: percentile(durations, 50),
        p95,
        avgSize: sizes.length ? Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length) : null,
        lastId: list[list.length - 1].id
      });

      // Status classes
      const s5 = list.filter((e) => e.status >= 500);
      add("server", "critical", "Server error (5xx)", g, s5,
        `${s5.length} request gagal dengan status ${unique(s5.map((e) => e.status)).join(", ")}.`, FIX.server);

      const s4 = list.filter((e) => e.status >= 400 && e.status < 500);
      const buckets = [
        ["auth", "Autentikasi gagal (401/403)", (s) => s === 401 || s === 403, FIX.auth],
        ["notfound", "Endpoint tidak ditemukan (404)", (s) => s === 404 || s === 410, FIX.notFound],
        ["validation", "Payload ditolak (400/422)", (s) => s === 400 || s === 422, FIX.validation],
        ["ratelimit", "Rate limit (429)", (s) => s === 429, FIX.rateLimit]
      ];
      const handled = new Set();
      for (const [type, title, test, fix] of buckets) {
        const hit = s4.filter((e) => test(e.status));
        hit.forEach((e) => handled.add(e));
        add(type, "warning", title, g, hit, `${hit.length} request dengan status ${unique(hit.map((e) => e.status)).join(", ")}.`, fix);
      }
      const other4 = s4.filter((e) => !handled.has(e));
      add("client", "warning", "Client error (4xx)", g, other4,
        `${other4.length} request dengan status ${unique(other4.map((e) => e.status)).join(", ")}.`, FIX.client);

      const net = list.filter((e) => e.state === "error" && !isCancelled(e));
      add("network", "critical", "Request gagal tanpa response", g, net,
        `Error: ${unique(net.map((e) => e.error)).join(", ")}.`, FIX.network);

      const cancelled = list.filter(isCancelled);
      if (cancelled.length >= 3) {
        add("cancelled", "info", "Sering dibatalkan", g, cancelled, `${cancelled.length} request dibatalkan sebelum selesai.`, FIX.cancelled);
      }

      // Latency (p95 per endpoint)
      if (p95 != null && p95 > LIMITS.slow) {
        const slow = done.filter((e) => e.durationMs > LIMITS.slow);
        add("slow", p95 > LIMITS.critical ? "critical" : "warning", "Response lambat", g, slow,
          `p95 ${fmtMs(p95)} dari ${durations.length} request, paling lama ${fmtMs(durations[durations.length - 1])}.`, FIX.slow);
      }

      // Payload size
      const bigCrit = done.filter((e) => e.size > LIMITS.sizeCritical);
      const bigWarn = done.filter((e) => e.size > LIMITS.sizeWarn && e.size <= LIMITS.sizeCritical);
      const big = bigCrit.length ? bigCrit.concat(bigWarn) : bigWarn;
      if (big.length) {
        add("size", bigCrit.length ? "critical" : "warning", "Response terlalu besar", g, big,
          `Ukuran terbesar ${fmtBytes(Math.max(...big.map((e) => e.size)))}. Batas wajar ≤ ${fmtBytes(LIMITS.sizeWarn)}.`, FIX.big);
      }

      // Compression
      const raw = done.filter((e) => !e.fromCache && e.size >= LIMITS.compressMin && e.encoding === "" &&
        TEXTUAL.test(e.mime || ""));
      add("compress", "info", "Response tidak dikompresi", g, raw,
        `${raw.length} response teks ≥ ${fmtBytes(LIMITS.compressMin)} tanpa Content-Encoding.`, FIX.compress);

      // Duplicates: identical method + URL + body fired in quick succession
      const sorted = [...list].sort((a, b) => a.startTs - b.startTs);
      const lastSeen = new Map();
      const dupes = new Set();
      for (const e of sorted) {
        const id = `${e.url} ${e.bodyKey || ""}`;
        const prev = lastSeen.get(id);
        if (prev && e.startTs - prev.startTs <= LIMITS.dupWindow) { dupes.add(prev); dupes.add(e); }
        lastSeen.set(id, e);
      }
      const dupList = sorted.filter((e) => dupes.has(e));
      add("duplicate", "warning", "Request duplikat", g, dupList,
        `${dupList.length} request identik terkirim dalam jeda kurang dari ${LIMITS.dupWindow / 1000} detik.`, FIX.duplicate);

      // N+1: many distinct ids on the same templated endpoint in a short burst
      let nPlusOne = [];
      if (g.path.includes(":id")) {
        let lo = 0;
        for (let hi = 0; hi < sorted.length; hi++) {
          while (sorted[hi].startTs - sorted[lo].startTs > LIMITS.burstWindow) lo++;
          const win = sorted.slice(lo, hi + 1);
          if (unique(win.map((e) => e.url)).length >= LIMITS.burstCount && win.length > nPlusOne.length) nPlusOne = win;
        }
      }
      add("nplusone", "warning", "Pola N+1", g, nPlusOne,
        `${unique(nPlusOne.map((e) => e.url)).length} ID berbeda dipanggil satu per satu dalam ${LIMITS.burstWindow / 1000} detik.`, FIX.nPlusOne);

      if (list.length >= LIMITS.chatty && !dupList.length && !nPlusOne.length) {
        add("chatty", "info", "Sering dipanggil", g, list, `${list.length} kali dipanggil.`, FIX.chatty);
      }

      // Security
      const leaks = list.filter((e) => parseUrl(e.url).params.some((k) => SENSITIVE_PARAM.test(k)));
      if (leaks.length) {
        const names = unique(leaks.flatMap((e) => parseUrl(e.url).params.filter((k) => SENSITIVE_PARAM.test(k))));
        add("sensitive", "warning", "Data sensitif di URL", g, leaks, `Parameter ${names.join(", ")} terlihat di query string.`, FIX.sensitive);
      }
      const insecure = list.filter((e) => { const u = parseUrl(e.url); return u.protocol === "http:" && !LOCAL_HOST.test(u.hostname); });
      add("insecure", "warning", "Koneksi tanpa HTTPS", g, insecure, `${insecure.length} request lewat HTTP.`, FIX.insecure);
    }

    findings.sort((a, b) => RANK[b.severity] - RANK[a.severity] || b.count - a.count);
    for (const list of byEntry.values()) list.sort((a, b) => RANK[b.severity] - RANK[a.severity]);
    endpoints.sort((a, b) => b.calls - a.calls || (b.p95 || 0) - (a.p95 || 0));

    const settled = entries.filter((e) => e.state !== "pending" && !isCancelled(e));
    const durations = entries.filter((e) => e.state === "done").map((e) => e.durationMs).filter(Number.isFinite).sort((a, b) => a - b);
    const failed = settled.filter(isFailed).length;

    return {
      stats: {
        total: entries.length,
        pending: entries.filter((e) => e.state === "pending").length,
        failed,
        errorRate: settled.length ? failed / settled.length : 0,
        p50: percentile(durations, 50),
        p95: percentile(durations, 95),
        bytes: entries.reduce((sum, e) => sum + (Number.isFinite(e.size) ? e.size : 0), 0)
      },
      counts: {
        critical: findings.filter((f) => f.severity === "critical").length,
        warning: findings.filter((f) => f.severity === "warning").length,
        info: findings.filter((f) => f.severity === "info").length
      },
      findings,
      byEntry,
      endpoints
    };
  }

  root.MeowAnalyzer = { analyze, parseUrl, normalizePath, fmtBytes, fmtMs, speed, isFailed, isCancelled, LIMITS };
})(typeof window !== "undefined" ? window : globalThis);
