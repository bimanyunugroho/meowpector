# Meowpector

Inspector XHR/Fetch dan console untuk full-stack developer dan QA. Menangkap request API dan error JavaScript di tab aktif, menghubungkan keduanya, lalu membuat bug report yang siap ditempel ke Jira, GitHub, atau Linear.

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

## Alur kerja

1. **Capture**: request (fetch, XHR, form, redirect) dan error JavaScript direkam bersama.
2. **Detect**: temuan dihitung dari data yang tertangkap. Tidak ada temuan tanpa bukti.
3. **Investigate**: buka request untuk melihat header, payload, response, dan timeline fasenya.
4. **Report**: buat laporan Markdown dari request, response, console terkait, dan analisis.
5. **Share**: salin Markdown, atau unduh `.md` dan screenshot `.png`.

## Tampilan

| Menu | Isi |
|---|---|
| Network | Kartu ringkasan, daftar request (terbaru di atas), dan detail dengan tab Ringkasan, Header, Payload, Response, Timeline. Mode Timeline menampilkan urutan waktu dan error console di sumbu yang sama. |
| Console | Error JavaScript, promise yang gagal, dan warning. Setiap error menunjukkan request yang terjadi tepat sebelumnya, dan stack trace bisa dibuka. |
| Insights | Tingkat gagal, p50, p95, temuan yang diurutkan dari yang paling kritis, dan tabel endpoint. |
| Bug report | Pilih request, pilih bagian yang disertakan, lalu salin atau unduh laporan. |

Shortcut: `/` fokus ke pencarian, `↑` `↓` pindah request, `Esc` tutup detail.

Filter teks mendukung banyak kata (semua harus cocok). Awali kata dengan `-` untuk mengecualikannya.

Yang direkam hanya GET, POST, PUT, PATCH, dan DELETE. OPTIONS (preflight CORS) dan HEAD diabaikan. Redirect (misalnya PATCH → 303 → GET pada Laravel/Inertia) tetap satu baris, sama seperti yang dilihat halaman: status akhir, request body, dan response body akhir. Rantai redirect-nya ada di Ringkasan dan tab Response. FormData ditampilkan sebagai tabel field.

Header dan nilai sensitif (`Authorization`, `Cookie`, `token`, `password`, dan sejenisnya) disamarkan secara default di tampilan. Di laporan dan cURL, nilainya diganti `[REDACTED]` atau `<REDACTED>`.

## Aturan analisis

Setiap temuan menampilkan **bukti** (nilai yang benar-benar tertangkap), **penyebab** yang mungkin, dan **tingkat keyakinan**:

- **Pasti**: bisa dipastikan dari data (misalnya status 401 pada request yang tidak membawa Authorization).
- **Kemungkinan**: didukung data, tapi penyebabnya perlu dicek di kode.
- **Perlu dicek**: ada gejala, tapi bukti belum cukup untuk menyimpulkan.

| Temuan | Kriteria | Level |
|---|---|---|
| Server error | Status 5xx. Jika pesan server menyebut sebuah field dan request mengirim field itu sebagai `null`, penyebab ditunjukkan. | Critical |
| Request tanpa response | Tidak ada response (CORS, DNS, offline). CORS hanya disimpulkan, karena Chrome tidak membuka detailnya ke ekstensi. | Critical |
| Error JavaScript | Error atau promise yang gagal. Ditautkan ke request yang selesai tepat sebelumnya (dalam 3 detik). Jika pesannya `reading 'map'` dan response tidak punya array itu, path array yang ada ditampilkan. | Critical / Warning |
| Response lambat | p95 per endpoint > 1 s (Critical jika > 3 s). Dipecah menjadi waktu tunggu server dan waktu unduh. | Warning |
| 401/403, 404, 400/422, 429 | Dikelompokkan per jenis dengan bukti dari header dan response. | Warning |
| Request duplikat | Method, URL, dan body identik dalam 1 detik. Jarak di bawah 20 ms ditandai sebagai pengiriman ganda. | Warning |
| Pola N+1 | ≥ 5 ID berbeda pada endpoint yang sama dalam 2 detik | Warning |
| Response besar | > 500 KB (Critical jika > 2 MB) | Warning |
| Data sensitif di URL | `token`, `api_key`, `password`, dll. di query string | Warning |
| Tanpa HTTPS | HTTP di luar localhost | Warning |
| Tidak dikompresi | Response teks ≥ 10 KB tanpa gzip/br | Info |
| Sering dipanggil | ≥ 10 kali pada satu endpoint | Info |

Warna durasi di daftar: hijau ≤ 300 ms, kuning ≤ 1 s, merah > 1 s.

## Batasan

- Body response dibaca dari halaman, jadi request yang terjadi sebelum ekstensi dipasang perlu reload halaman.
- Jika service worker baru aktif setelah halaman dimuat, URL halaman diambil dari tab itu sendiri.
- Stream (`text/event-stream`) dan file biner tidak dibaca body-nya agar tidak membebani memori.
- Body di atas 2 MB dipotong, dan tampilan hanya menampilkan 200 KB pertama.
- Screenshot hanya bisa diambil saat tab halaman yang dites sedang aktif.
- Temuan N+1 dan duplikat adalah dugaan dari pola waktu. Konfirmasikan di kode sebelum memperbaiki.
- Firefox belum diuji secara menyeluruh; Chrome sudah.
