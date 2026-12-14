# Meowpector

Inspector XHR/Fetch untuk full-stack developer dan QA. Menangkap setiap request API di tab aktif, menandai yang gagal, lambat, atau boros, lalu membuat bug report yang siap ditempel ke Jira, GitHub, atau Linear.

## Instalasi

**Chrome / Edge**
1. Ekstrak `meowpector.zip` ke folder baru, misalnya `meowpector`.
2. Buka `chrome://extensions`, aktifkan **Developer mode**.
3. Klik **Load unpacked**, pilih folder hasil ekstrak.
4. Reload halaman yang ingin dites.

Zip yang sama bisa langsung diupload ke Chrome Web Store, Edge Add-ons, atau Firefox AMO.

**Firefox (128+)**
1. Buka `about:debugging#/runtime/this-firefox`.
2. Klik **Load Temporary Add-on**, pilih `manifest.json`.

## Tempat membuka

- **Popup**: klik ikon ekstensi. Tombol di pojok kanan atas membuka tampilan penuh di tab baru.
- **DevTools**: tab **Meowpector** di DevTools (F12). Paling nyaman untuk sesi testing panjang.

## Fitur

| Area | Isi |
|---|---|
| Requests | Daftar request, terbaru di paling atas, dengan method, path, status, durasi, ukuran. Filter teks (`-kata` untuk exclude), method, dan status. |
| Detail | Overview + analisis, Headers (token disamarkan), Payload (query + body), Response (JSON diformat). |
| Copy cURL | Perintah cURL lengkap untuk replay di terminal atau import ke Postman. |
| Copy bug report | Markdown berisi lingkungan, langkah reproduksi, temuan, cURL (token disamarkan), dan potongan response. |
| Insights | Error rate, p50/p95, temuan per endpoint beserta rekomendasi, dan tabel endpoint (ID di path disatukan jadi `:id`). |
| Preserve log | Request tetap tersimpan saat reload atau pindah halaman. |
| Pause | Berhenti merekam sementara. |

Yang direkam hanya GET, POST, PUT, PATCH, dan DELETE. OPTIONS (preflight CORS) dan HEAD diabaikan. Redirect (misalnya PATCH → 303 → GET pada Laravel/Inertia) tetap satu baris, sama seperti yang dilihat halaman: status akhir, request body, dan response body akhir. Rantai redirect-nya ada di Overview. FormData ditampilkan sebagai tabel field.

Shortcut: `/` cari, `↑` `↓` pindah request, `Esc` tutup detail.

## Aturan analisis

| Temuan | Kriteria | Level |
|---|---|---|
| Server error | Status 5xx | Critical |
| Request gagal | Tidak ada response (CORS, DNS, offline). Request yang dibatalkan tidak dihitung gagal. | Critical |
| Response lambat | p95 per endpoint > 1 s (Critical jika > 3 s) | Warning |
| 401/403, 404, 400/422, 429 | Dikelompokkan per jenis dengan saran spesifik | Warning |
| Request duplikat | Method + URL + body identik dalam < 1 s | Warning |
| Pola N+1 | ≥ 5 ID berbeda pada endpoint yang sama dalam 2 s | Warning |
| Response besar | > 500 KB (Critical jika > 2 MB) | Warning |
| Data sensitif di URL | `token`, `api_key`, `password`, dll. di query string | Warning |
| Tanpa HTTPS | HTTP di luar localhost | Warning |
| Tidak dikompresi | Response teks ≥ 10 KB tanpa gzip/br | Info |
| Sering dipanggil | ≥ 10 kali pada satu endpoint | Info |

Warna durasi di daftar: hijau ≤ 300 ms, kuning ≤ 1 s, merah > 1 s.

## Batasan

- Body response dibaca dari halaman, jadi request yang terjadi sebelum ekstensi dipasang perlu reload halaman.
- Stream (`text/event-stream`) dan file biner tidak dibaca body-nya agar tidak membebani memori.
- Body di atas 2 MB dipotong.
