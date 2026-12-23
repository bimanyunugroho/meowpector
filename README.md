# Meowpector 🐱

Alat buat ngecek web kamu **oke atau nggak**. Dia ngerekam obrolan web sama server (request API) dan error JavaScript, nyambungin dua-duanya, terus bantu bikin laporan bug. Cocok buat QA dan developer.

## Cara pasang

**Chrome / Edge**
1. Ekstrak zip-nya ke satu folder.
2. Buka `chrome://extensions`, nyalain **Developer mode**.
3. Klik **Load unpacked**, pilih folder `meowpector`.
4. Reload web yang mau dites.

**Firefox (128+)**: buka `about:debugging#/runtime/this-firefox`, klik **Load Temporary Add-on**, pilih `manifest.json`.

Kalau udah pernah pasang versi lama, cukup timpa foldernya terus klik tombol reload di `chrome://extensions`.

## Cara pakai

1. Klik ikon Meowpector, atau buka DevTools (F12) tab **Meowpector**.
2. Pakai web-nya kayak biasa.
3. Lihat kotak paling atas:

| Tanda | Artinya |
|---|---|
| ✅ Oke, aman! | Nggak ada yang rusak |
| ⚠️ Jalan sih, tapi cek dulu | Jalan, tapi ada yang janggal |
| ❌ Nggak oke nih | Ada request gagal atau halaman error |
| ⏳ Bentar, masih loading | Masih nunggu balasan server |

4. Klik kotaknya buat loncat ke masalah paling parah.
5. Klik **Lapor bug**, salin, tempel ke Jira / GitHub / Linear.

## Isi menunya

| Menu | Buat apa |
|---|---|
| Request | Daftar semua request. Klik satu buat lihat Kesimpulan, Header, Dikirim, Balasan, Waktu. |
| Error | Error di halaman, plus request yang jalan sebelumnya. |
| Ringkasan | Semua temuan (paling parah di atas) dan angka per alamat API. |
| Lapor Bug | Laporan otomatis dari request yang lagi kamu pilih. |

Semuanya pakai data yang sama: pilih request di mana pun, menu lain ikut nunjuk ke request itu.

Error dianggap "punya" sebuah request kalau muncul maksimal 3 detik setelah request itu selesai. Aturan ini sama di detail, Urutan, menu Error, dan laporan.

Shortcut: `/` buat cari, `↑` `↓` pindah request, `Esc` tutup detail. Di kotak cari, kasih `-` di depan kata yang mau dibuang.

## Soal data rahasia

Token, password, Authorization, Cookie, dan sejenisnya disensor di cURL dan laporan. Di layar, header dan data yang dikirim juga disensor (bisa dibuka), tapi **URL ditampilin apa adanya**, jadi hati-hati pas screenshot atau share screen. Tetep **baca dulu laporannya** sebelum dibagiin, karena pesan error atau isi teks bebas bisa aja nyelipin hal rahasia.

## Kapan sesuatu dianggap bermasalah

| Temuan | Syaratnya |
|---|---|
| Server lagi error | Status 5xx |
| Nggak ada balasan | CORS, DNS, offline, server mati |
| Error di halaman | Error JavaScript atau promise gagal |
| Lemot | p95 per alamat > 1 detik (parah kalau > 3 detik) |
| Ditolak login/akses, 404, 400/422, 429 | Sesuai status dari server |
| Kekirim dobel | Request yang sama persis dalam 1 detik |
| Dipanggil satu-satu (N+1) | 5+ ID beda ke alamat yang sama dalam 2 detik |
| Balasan kegedean | > 500 KB (parah kalau > 2 MB) |
| Rahasia di URL, belum HTTPS | Dicek dari alamatnya |
| Belum dikompres | Teks 10 KB+ tanpa gzip/br |
| Sering banget dipanggil | 10 kali atau lebih |

Tiap temuan ada buktinya, plus seberapa yakin: **Udah pasti**, **Kayaknya iya**, atau **Belum pasti**.

## Yang perlu kamu tahu

- Request sebelum ekstensi dipasang butuh reload halaman dulu.
- Yang direkam cuma GET, POST, PUT, PATCH, DELETE.
- File, gambar, dan stream nggak dibaca isinya. Isi di atas 2 MB dipotong.
- Screenshot cuma bisa kalau tab web-nya lagi kebuka.
- Temuan "dobel" dan "N+1" itu tebakan dari pola waktu, cek kodenya dulu.
- Firefox belum dites menyeluruh.
