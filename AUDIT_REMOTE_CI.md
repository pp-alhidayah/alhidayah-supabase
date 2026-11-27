# Laporan validasi CI dan koneksi — 27 November 2026

## Perubahan dalam paket

- Workflow `.github/workflows/verify.yml` untuk pemeriksaan GitHub Actions.
- Script `test:server` menjalankan tes backend TypeScript termasuk tes kode aktivasi setup.
- Preflight statis memeriksa 9 hal, termasuk kolom periode iuran dan pengamanan pembuatan Super Admin pertama.
- Kode aktivasi awal produksi menggunakan `INITIAL_SETUP_SECRET` di server environment dan diverifikasi sebelum Super Admin pertama dibuat.

## Pemeriksaan lokal yang benar-benar lulus

| Pemeriksaan | Hasil |
|---|---:|
| Preflight statis | 9/9 lulus |
| Adapter PostgreSQL terisolasi | 6/6 lulus |
| Sintaks TypeScript/TSX | 127 file, 0 kesalahan |
| Tabel target dalam schema | 20, tanpa duplikasi |
| Cakupan RLS dalam schema | 20/20 |

## Status koneksi eksternal

- Supabase terhubung dan schema 20 tabel telah diterapkan pada project `pondok-alhidayah`.
- GitHub repo `maghfuri14/pondok` dapat dibaca, tetapi izin yang dilaporkan adalah `pull: true`, `push: false`. Karena itu perubahan lokal ini belum dapat didorong dan workflow belum dijalankan di GitHub Actions.
- GitHub Actions API saat diperiksa belum memiliki workflow run untuk repo.
- Netlify belum memiliki site/deployment yang bisa diuji. Environment variables rahasia belum dibuat.

## Validasi yang belum dilakukan

`npm install` timeout pada lingkungan kerja. Akibatnya build Vite, typecheck lengkap, unit test penuh, dan bundling fungsi belum dijalankan. Uji Netlify HTTPS, iframe Blogspot Android, serta transaksi API/PostgreSQL nyata juga belum dilakukan.

Paket migrasi perlu masuk ke branch deploy GitHub melalui akses tulis atau unggah manual. Jangan tandai siap operasional sebelum seluruh validasi di atas lulus.
