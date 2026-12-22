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
  const CONF = { sure: "Pasti", likely: "Kemungkinan", check: "Perlu dicek" };
  const CATEGORY = {
    server: "Server", auth: "Autentikasi", request: "Request", network: "Jaringan",
    performance: "Performa", payload: "Payload", security: "Keamanan", frontend: "Frontend", pattern: "Pola"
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

  // Console events that happened while a request was in flight or shortly after it finished.
  function relatedConsole(entry, consoleList) {
    const from = entry.startTs - 200;
    const to = (entry.endTs ?? entry.startTs) + LIMITS.consoleWindow;
    return consoleList.filter((c) => c.pageId === entry.pageId && c.ts >= from && c.ts <= to);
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

  // ---------- analysis ----------

  function analyze(entries, consoleList = [], opts = {}) {
    const page = parseUrl(opts.pageUrl || "");
    const list = [...entries].sort((a, b) => a.startTs - b.startTs);
    const findings = [];
    const byEntry = new Map();
    const endpoints = [];

    function add(f) {
      const ids = unique(f.entries.map((e) => e.id));
      if (!ids.length) return;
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
        count: ids.length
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
          ? `Pesan server menyebut "${nulls[0]}", dan request mengirim ${nulls.map((k) => `"${k}": null`).join(", ")}. Kemungkinan field itu wajib diisi di database. Kirim nilai yang sesuai, atau ubah validasi di backend.`
          : msg
            ? "Penyebab ada di server. Cocokkan pesan dan trace ID di atas dengan log backend pada waktu yang sama."
            : "Server tidak menjelaskan penyebabnya. Cek log backend pada waktu yang sama.";
        add({
          key: `server|${g.key}`, severity: "critical", category: CATEGORY.server,
          title: "Server error (5xx)", label, host,
          summary: `${s5.length} dari ${all.length} request ke ${label} gagal dengan status ${unique(s5.map((e) => e.status)).join(", ")}.`,
          evidence: [
            ...s5.slice(0, 3).map(row),
            msg && `Pesan server: "${msg}"`,
            trace && `Trace ID: ${trace}`,
            nulls.length && `Request body: ${nulls.map((k) => `${k} = null`).join(", ")}`
          ],
          cause,
          confidence: nulls.length ? CONF.likely : msg ? CONF.likely : CONF.check,
          action: "Buka log backend pada waktu request di atas dan cocokkan dengan Trace ID.",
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
          cause = "Request dikirim tanpa Authorization maupun Cookie. Token kemungkinan belum tersedia saat request dijalankan. Cek urutan login dan inisialisasi app.";
          confidence = CONF.sure;
        } else if (expired) {
          cause = "Token dikirim, tetapi server menyebutnya sudah kedaluwarsa. Periksa alur refresh token dan apakah request diulang setelah refresh.";
          confidence = CONF.sure;
        } else {
          cause = "Kredensial dikirim, tetapi ditolak. Periksa role atau permission user untuk endpoint ini.";
          confidence = CONF.likely;
        }
        add({
          key: `auth|${g.key}`, severity: "warning", category: CATEGORY.auth,
          title: "Autentikasi gagal", label, host,
          summary: `${s401.length} request ke ${label} ditolak dengan status ${unique(s401.map((e) => e.status)).join(", ")}.`,
          evidence: [
            ...s401.slice(0, 3).map(row),
            `Authorization: ${s.auth ? "ada" : "tidak ada"} · Cookie: ${s.cookie ? "ada" : "tidak ada"}`,
            msg && `Pesan server: "${msg}"`
          ],
          cause, confidence,
          action: "Cek header Authorization di tab Headers, lalu cek masa berlaku token.",
          entries: s401
        });
      }

      // 404: if the same endpoint works for other IDs, the route is right and this ID is the problem.
      const s404 = all.filter((e) => e.status === 404 || e.status === 410);
      if (s404.length) {
        const ids = unique(s404.flatMap((e) => parseUrl(e.url).path.split("/").filter(isId)));
        const cause = ok > 0
          ? `Endpoin yang sama berhasil untuk ${ok} request lain, jadi route sudah benar. ID yang diminta tidak ada, mungkin sudah dihapus atau berasal dari environment lain.`
          : "Semua request ke endpoin ini gagal 404. Periksa base URL, versi API, dan route di backend.";
        add({
          key: `notfound|${g.key}`, severity: "warning", category: CATEGORY.request,
          title: "Resource tidak ditemukan (404)", label, host,
          summary: `${s404.length} dari ${all.length} request ke ${label} mengembalikan 404.`,
          evidence: [
            ...s404.slice(0, 3).map(row),
            ids.length && `ID yang tidak ditemukan: ${ids.slice(0, 3).join(", ")}`,
            `Request ke endpoin ini yang berhasil: ${ok}`
          ],
          cause,
          confidence: ok > 0 ? CONF.likely : CONF.sure,
          action: "Cocokkan ID di URL dengan data yang tampil di halaman.",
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
          ? `Field ${nulls.join(", ")} dikirim sebagai null dan ditolak. Kirim string kosong atau hapus field itu, sesuai aturan validasi.`
          : fields.length
            ? `Server menolak nilai field ${fields.join(", ")}. Bandingkan nilainya dengan request body di tab Payload dan dengan aturan validasi.`
            : "Server menolak payload tanpa menyebut field. Cocokkan request dengan dokumentasi API.";
        add({
          key: `validation|${g.key}`, severity: "warning", category: CATEGORY.request,
          title: "Payload ditolak (400/422)", label, host,
          summary: `${s422.length} dari ${all.length} request ke ${label} ditolak server.`,
          evidence: [
            ...s422.slice(0, 3).map(row),
            fields.length && `Field yang ditolak: ${fields.join(", ")}`,
            nulls.length && `Dikirim null: ${nulls.join(", ")}`,
            msg && `Pesan server: "${msg}"`
          ],
          cause,
          confidence: nulls.length || fields.length ? CONF.sure : CONF.check,
          action: "Bandingkan body request dengan skema validasi di backend.",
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
          title: "Rate limit (429)", label, host,
          summary: `${s429.length} request ke ${label} kena rate limit.`,
          evidence: [
            ...s429.slice(0, 3).map(row),
            `Puncak: ${burst} request dalam ${LIMITS.rateWindow / 1000} detik`,
            retry && `Retry-After: ${retry.retryAfter}`
          ],
          cause: `Request ke endpoin ini terjadi ${burst} kali dalam ${LIMITS.rateWindow / 1000} detik, melebihi batas server. Tambahkan debounce, kurangi polling, atau patuhi Retry-After.`,
          confidence: CONF.sure,
          action: "Tunda request ulang sesuai Retry-After.",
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
        if (/CONNECTION_REFUSED/.test(err)) cause = "Server menolak koneksi. Kemungkinan service mati atau port salah.";
        else if (/NAME_NOT_RESOLVED/.test(err)) cause = "Nama host tidak bisa di-resolve (DNS). Cek nama domain dan konfigurasi DNS.";
        else if (/CERT|SSL/.test(err)) cause = "Sertifikat TLS bermasalah: kedaluwarsa atau tidak cocok dengan domain.";
        else if (/INTERNET_DISCONNECTED|NETWORK_CHANGED/.test(err)) cause = "Perangkat sedang offline atau jaringan berpindah saat request berjalan.";
        else if (/ERR_FAILED/.test(err) && crossOrigin) {
          cause = "Kemungkinan diblokir CORS. Chrome menyembunyikan detail CORS dari ekstensi, jadi cek header Access-Control-Allow-Origin di server.";
          confidence = CONF.likely;
        } else {
          cause = "Request tidak mendapat response. Cek log server dan tab Console.";
          confidence = CONF.check;
        }
        add({
          key: `network|${g.key}`, severity: "critical", category: CATEGORY.network,
          title: "Request tanpa response", label, host,
          summary: `${net.length} dari ${all.length} request ke ${label} gagal sebelum ada response.`,
          evidence: [
            `Error browser: ${unique(net.map((e) => e.error)).join(", ")}`,
            crossOrigin ? `Lintas origin: halaman ${page.origin}, request ${parseUrl(net[0].url).origin}` : "Request same-origin",
            ...net.slice(0, 2).map(row)
          ],
          cause, confidence,
          action: "Cek URL, jalankan ulang request dengan cURL dari tab Overview.",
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
          cause = "Sebagian besar waktu habis menunggu server, bukan transfer data. Masalahnya kemungkinan di backend: query lambat, N+1 di ORM, atau panggilan ke service lain. Profil endpoin ini di server.";
          confidence = CONF.likely;
        } else if (dl != null && dl >= 0.4 * total && size > LIMITS.sizeWarn) {
          cause = `Sebagian besar waktu dipakai mengunduh ${fmtBytes(size)}. Kurangi field yang dikirim, tambahkan pagination, atau aktifkan kompresi.`;
          confidence = CONF.sure;
        } else if (ttfb != null) {
          cause = "Server membalas cepat, tetapi total waktu tetap lama. Penyebabnya kemungkinan di jaringan atau browser (koneksi baru, TLS, redirect).";
          confidence = CONF.check;
        } else {
          cause = "Rincian waktu tidak tersedia untuk request ini. Ulangi dengan tab Network di DevTools.";
          confidence = CONF.check;
        }
        add({
          key: `slow|${g.key}`, severity: p95 > LIMITS.critical ? "critical" : "warning", category: CATEGORY.performance,
          title: "Response lambat", label, host,
          summary: `p95 ${label} ${fmtMs(p95)} dari ${durations.length} request sukses, ${slow.length} di atas 1 detik.`,
          evidence: [
            `Paling lama #${worst.n}: total ${fmtMs(total)}`,
            ttfb != null && `Tunggu server: ${fmtMs(ttfb)} (${pct(ttfb, total)}% dari total)`,
            dl != null && `Unduh body: ${fmtMs(dl)} untuk ${fmtBytes(size)}`,
            p50 != null && `Median p50: ${fmtMs(p50)}`
          ],
          cause, confidence,
          action: "Buka tab Timeline di detail request untuk melihat rincian fase.",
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
          ? `Request terkirim dua kali dalam ${min} ms. Hampir pasti dua handler memanggil API yang sama, atau tombol terklik ganda. Cek event listener dan submit handler.`
          : `Request diulang setelah ${min}–${max} ms. Kemungkinan efek render ulang atau dependency useEffect yang berubah. Cek apakah data bisa diambil dari cache (React Query, SWR).`;
        add({
          key: `duplicate|${g.key}`, severity: "warning", category: CATEGORY.request,
          title: "Request duplikat", label, host,
          summary: `${pairs.length} pasang request identik ke ${label} dalam ${LIMITS.dupWindow / 1000} detik.`,
          evidence: [
            ...pairs.slice(0, 3).map(([a, b, gap]) => `#${a.n} → #${b.n}: jarak ${gap} ms`),
            `Request body sama: ${pairs.some((p) => p[0].bodyKey) ? "ya" : "tidak ada body (GET)"}`
          ],
          cause,
          confidence: CONF.likely,
          action: "Cek pemanggil request di tab Overview, lalu pastikan hanya satu yang berjalan.",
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
            title: "Pola N+1", label, host,
            summary: `${unique(best.map((e) => e.url)).length} ID berbeda dipanggil satu per satu dalam ${Math.round(span)} ms.`,
            evidence: [
              `ID: ${ids.slice(0, 6).join(", ")}${ids.length > 6 ? ` (+${ids.length - 6})` : ""}`,
              `${best.length} request dalam ${Math.round(span)} ms, semuanya ${g.method}`
            ],
            cause: "Pola ini cocok dengan pemanggilan per item di dalam loop. Konfirmasi di kode. Jika benar, ganti dengan endpoin batch (misalnya ?ids=...).",
            confidence: CONF.likely,
            action: "Cari loop yang memanggil endpoin ini, lalu ganti dengan satu request batch.",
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
          title: "Response besar", label, host,
          summary: `${big.length} response ke ${label} lebih dari ${fmtBytes(LIMITS.sizeWarn)}. Terbesar ${fmtBytes(worst.size)}.`,
          evidence: [
            `#${worst.n}: ${fmtBytes(worst.size)} dalam ${fmtMs(worst.durationMs)}`,
            arr && `Array terpanjang: ${arr.path} berisi ${arr.len} item`
          ],
          cause: arr && arr.len >= 100
            ? `Response memuat ${arr.len} item sekaligus. Kemungkinan tidak ada pagination.`
            : "Response berisi data yang tidak dipakai di layar. Kurangi field atau aktifkan kompresi.",
          confidence: arr && arr.len >= 100 ? CONF.likely : CONF.check,
          action: "Tambahkan pagination atau pilih field yang diperlukan.",
          entries: big
        });
      }

      // Compression: textual response, not from cache, sent without Content-Encoding.
      const raw = done.filter((e) => !e.fromCache && e.size >= LIMITS.compressMin && !e.encoding && TEXTUAL.test(e.mime || ""));
      if (raw.length) {
        add({
          key: `compress|${g.key}`, severity: "info", category: CATEGORY.payload,
          title: "Tidak dikompresi", label, host,
          summary: `${raw.length} response teks ke ${label} dikirim tanpa kompresi.`,
          evidence: raw.slice(0, 3).map((e) => `#${e.n}: ${fmtBytes(e.size)} · ${e.mime}`),
          cause: "Header Content-Encoding tidak ada, jadi server mengirim teks mentah.",
          confidence: CONF.sure,
          action: "Aktifkan gzip atau brotli di server atau CDN.",
          entries: raw
        });
      }

      // Security: tokens in the query string end up in logs and history.
      const leaks = all.filter((e) => parseUrl(e.url).params.some((k) => SENSITIVE_PARAM.test(k)));
      if (leaks.length) {
        const names = unique(leaks.flatMap((e) => parseUrl(e.url).params.filter((k) => SENSITIVE_PARAM.test(k))));
        add({
          key: `sensitive|${g.key}`, severity: "warning", category: CATEGORY.security,
          title: "Data sensitif di URL", label, host,
          summary: `Parameter ${names.join(", ")} dikirim lewat query string.`,
          evidence: [`${leaks.length} request membawa parameter tersebut`],
          cause: "Nilai di URL tercatat di log server, riwayat browser, dan header Referer.",
          confidence: CONF.sure,
          action: "Pindahkan ke header Authorization atau ke body request.",
          entries: leaks
        });
      }

      const insecure = all.filter((e) => { const u = parseUrl(e.url); return u.protocol === "http:" && !LOCAL_HOST.test(u.hostname); });
      if (insecure.length) {
        add({
          key: `insecure|${g.key}`, severity: "warning", category: CATEGORY.security,
          title: "Koneksi tanpa HTTPS", label, host,
          summary: `${insecure.length} request ke ${label} memakai HTTP.`,
          evidence: [parseUrl(insecure[0].url).origin],
          cause: "Data dikirim tanpa enkripsi.",
          confidence: CONF.sure,
          action: "Pakai HTTPS untuk semua endpoin di luar localhost.",
          entries: insecure
        });
      }

      if (all.length >= LIMITS.chatty && !pairs.length && !s429.length) {
        add({
          key: `chatty|${g.key}`, severity: "info", category: CATEGORY.pattern,
          title: "Sering dipanggil", label, host,
          summary: `${label} dipanggil ${all.length} kali di halaman ini.`,
          evidence: [`${all.length} request, median ${fmtMs(p50)}`],
          cause: "Data yang sama mungkin bisa disimpan di cache atau diambil sekali.",
          confidence: CONF.check,
          action: "Cek apakah pemanggilan berulang memang diperlukan.",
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
      const c = events[0];
      const e = precedingRequest(c, list);
      const gap = e ? Math.round(c.ts - e.endTs) : null;
      const dg = (e && e.digest) || {};
      const prop = (READING.exec(c.message) || [])[1] || null;
      const severity = c.level === "error" ? "warning" : "critical";
      const evidence = [
        `${events.length}× · pertama ${clock(c.ts)}${c.source ? ` · ${c.source}${c.line ? `:${c.line}` : ""}` : ""}`
      ];
      let cause = "Tidak ada request API dalam 3 detik sebelumnya. Cek stack trace untuk sumbernya.";
      let confidence = CONF.check;
      let entries = [];

      if (e) {
        entries = [e];
        evidence.push(`Terjadi ${gap} ms setelah ${e.method} ${parseUrl(e.url).path} → ${e.status ?? "gagal"} (#${e.n})`);
        if (!e.digest || !dg.isJson) {
          evidence.push("Body response tidak tercatat, jadi isinya belum bisa dicek");
          cause = e.status >= 500
            ? `Response ${e.status} tidak ditangani di UI, lalu data kosong dibaca. Tambahkan penanganan error untuk status ini.`
            : "Error terjadi setelah request selesai. Cek kode yang memakai hasil request ini.";
          confidence = CONF.likely;
        } else if (prop && ARRAY_METHODS.has(prop)) {
          const arrays = dg.arrays || [];
          evidence.push(arrays.length
            ? `Array di response: ${arrays.map((a) => `${a.path} (${a.len} item)`).join(", ")}`
            : "Tidak ada array di response");
          cause = arrays.length
            ? `Frontend membaca ${prop} dari nilai undefined. Bandingkan path yang dipakai di kode dengan path array di atas. Kemungkinan path-nya salah, atau data belum ada saat dibaca.`
            : `Frontend mengharapkan array, tetapi response tidak memilikinya. Kontrak API dan kode frontend tidak cocok.`;
          confidence = CONF.likely;
        } else if (prop) {
          const present = (dg.keys || []).includes(prop);
          evidence.push(`Field '${prop}' ${present ? "ada" : "tidak ada"} di response (${(dg.keys || []).length} key diperiksa)`);
          if (!present) {
            cause = `Kode membaca field '${prop}' yang tidak ada di response. Nama field atau struktur wrapper (data, props) berbeda.`;
            confidence = CONF.likely;
          } else {
            cause = "Field ada di response, tetapi nilainya undefined saat dibaca. Cek urutan async dan kondisi awal state.";
            confidence = CONF.check;
          }
        }
      }

      add({
        key: `frontend|${key}`, severity, category: CATEGORY.frontend,
        title: `Error JavaScript: ${key.length > 70 ? `${key.slice(0, 70)}…` : key}`,
        summary: `${events.length} error JavaScript${e ? `, ${gap} ms setelah request ${e.method} ${parseUrl(e.url).path}` : ""}.`,
        evidence,
        cause, confidence,
        action: "Buka stack trace di tab Console dan cocokkan dengan kode di baris tersebut.",
        entries,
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
    analyze, relatedConsole, precedingRequest, parseUrl, normalizePath,
    fmtBytes, fmtMs, clock, speed, isFailed, isCancelled, LIMITS, CATEGORY, CONF
  };
})(typeof window !== "undefined" ? window : globalThis);
