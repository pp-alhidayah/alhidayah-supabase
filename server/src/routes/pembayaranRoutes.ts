import { Router } from 'express';
import type { DBConnection } from '../db';
import { requireAuth } from '../auth';
import { logActivity } from '../audit';
import { query, withTransaction, type Rows } from '../db';
import { asyncHandler, badRequest, notFound } from '../errors';
import { newId } from '../id';
import { nextNomorKuitansi, tahunDariTanggal } from '../kuitansi';
import { WRITE_ROLES } from '../roles';
import { requireRole } from '../auth';
import {
  isAfterKeluar,
  isBeforeEntryEvent,
  isBulanDitagihkan,
  isBulanGapNonaktif,
  requireDate,
  requireOneOf,
  requirePositiveInteger,
  requireText,
} from '../validation';

type Row = Record<string, unknown>;

export const pembayaranRoutes = Router();

const KATEGORI_EVENT = ['Jumadil Ula', 'Maulid', 'Romadhon', 'Dzulhijjah'] as const;
const METODE = ['Tunai', 'Transfer', 'Lainnya'] as const;
const JENIS = ['Penuh', 'Sebagian'] as const;
const BULAN_SINGKAT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Ags', 'Sep', 'Okt', 'Nov', 'Des'];

const Status = {
  Lunas: 'Lunas',
  Sebagian: 'Sebagian',
  Belum: 'Belum',
} as const;

function statusDari(tagihan: number, dibayar: number): string {
  if (tagihan > 0 && dibayar >= tagihan) return Status.Lunas;
  if (dibayar > 0) return Status.Sebagian;
  return Status.Belum;
}

async function rowsFrom(conn: DBConnection, sql: string, params: unknown[] = []): Promise<Row[]> {
  const [rows] = await conn.query(sql, params);
  return rows as Row[];
}

async function loadSantri(conn: DBConnection, id: string): Promise<Row> {
  const rows = await rowsFrom(conn, 'SELECT * FROM santri WHERE id = ?', [id]);
  const santri = rows[0];
  if (!santri) throw notFound('Data santri tidak ditemukan');
  return santri;
}

async function loadPeriods(conn: DBConnection, santriId: string): Promise<Array<{ mulai: string; sampai?: string }>> {
  const rows = await rowsFrom(
    conn,
    'SELECT mulai, sampai FROM santri_periode_nonaktif WHERE santri_id = ?',
    [santriId]
  );
  return rows.map((row) => ({
    mulai: String(row.mulai),
    ...(row.sampai ? { sampai: String(row.sampai) } : {}),
  }));
}

type TarifConfig = {
  active: Record<string, any>;
  archives: Row[];
};

async function loadTarifConfig(conn: DBConnection): Promise<TarifConfig> {
  const settings = await rowsFrom(conn, "SELECT nilai FROM pengaturan WHERE kunci = 'tarif'");
  let active: Record<string, any> = {
    syahriyah_mukim: 150000,
    syahriyah_nduduk: 100000,
    syahriyah_kilatan: 0,
    event_kilatan: 50000,
    periode_mulai: `${new Date().getFullYear()}-01`,
  };
  if (settings[0]?.nilai) {
    const value = settings[0].nilai;
    try {
      active = typeof value === 'string' ? JSON.parse(value) : value;
    } catch {
      throw badRequest('Pengaturan tarif tidak dapat dibaca');
    }
  }
  const archives = await rowsFrom(
    conn,
    "SELECT * FROM arsip_tarif WHERE status IN ('Diarsipkan', 'Dijadwalkan') ORDER BY periode_mulai DESC"
  );
  return { active, archives };
}

function tarifUntukPeriode(config: TarifConfig, yearMonth: string): Record<string, any> {
  const scheduled = config.archives
    .filter((row) => row.status === 'Dijadwalkan')
    .sort((a, b) => String(b.periode_mulai).localeCompare(String(a.periode_mulai)));
  const scheduledMatch = scheduled.find((row) => yearMonth >= String(row.periode_mulai));
  if (scheduledMatch) return scheduledMatch;

  const activeStart = String(config.active.periode_mulai || `${new Date().getFullYear()}-01`);
  if (yearMonth >= activeStart) return config.active;

  const archived = config.archives
    .filter((row) => row.status === 'Diarsipkan')
    .sort((a, b) => String(b.periode_mulai).localeCompare(String(a.periode_mulai)));
  const archiveMatch = archived.find((row) =>
    yearMonth >= String(row.periode_mulai) &&
    Boolean(row.periode_selesai) &&
    yearMonth <= String(row.periode_selesai)
  );
  return archiveMatch || config.active;
}

function potonganUntukBulan(waiver: Row | undefined, tarif: number): number {
  if (!waiver) return 0;
  const jenis = String(waiver.jenis || 'kustom');
  if (jenis === 'penuh') return tarif;
  if (jenis === 'setengah') return Math.round(tarif / 2);
  return Math.max(0, Math.min(Number(waiver.nominal_per_bulan) || 0, tarif));
}

/**
 * Versi API harus membentuk matriks seperti createEmptySyahriyahYear pada
 * service asli. Matriks dibuat satu tahun penuh ketika pembayaran pertama
 * dilakukan, bukan mengharuskan baris sudah ada di database.
 */
async function ensureSyahriyahYear(
  conn: DBConnection,
  santriId: string,
  kategori: string,
  tahun: number
): Promise<void> {
  const config = await loadTarifConfig(conn);
  const waivers = await rowsFrom(
    conn,
    'SELECT * FROM keringanan_syahriyah WHERE santri_id = ? AND tahun = ?',
    [santriId, tahun]
  );
  const existing = await rowsFrom(
    conn,
    'SELECT bulan, total_dibayar, status FROM syahriyah_bulan WHERE santri_id = ? AND tahun = ? ORDER BY bulan FOR UPDATE',
    [santriId, tahun]
  );
  const existingByMonth = new Map(existing.map((row) => [Number(row.bulan), row]));

  for (let bulan = 1; bulan <= 12; bulan += 1) {
    const ym = `${tahun}-${String(bulan).padStart(2, '0')}`;
    const tarifConfig = tarifUntukPeriode(config, ym);
    const tarif = Number(kategori === 'Nduduk' ? tarifConfig.syahriyah_nduduk : tarifConfig.syahriyah_mukim) || 0;
    const waiver = waivers.find((row) =>
      Number(row.bulan_mulai) <= bulan && Number(row.bulan_selesai) >= bulan
    );
    const potongan = potonganUntukBulan(waiver, tarif);
    const nominalTagihan = Math.max(0, tarif - potongan);
    const current = existingByMonth.get(bulan);

    // Keep paid months and already-lunas (including full-waiver) months
    // locked, exactly as getSyahriyahMatrix does in the original service.
    if (current && (Number(current.total_dibayar) > 0 || current.status === Status.Lunas)) continue;

    const status = nominalTagihan === 0 ? Status.Lunas : Status.Belum;
    if (current) {
      await conn.execute(
        'UPDATE syahriyah_bulan SET nominal_tagihan = ?, status = ?, keringanan = ? WHERE santri_id = ? AND tahun = ? AND bulan = ?',
        [nominalTagihan, status, potongan > 0, santriId, tahun, bulan]
      );
    } else {
      await conn.execute(
        `INSERT INTO syahriyah_bulan
         (id, santri_id, tahun, bulan, nominal_tagihan, total_dibayar, status, keringanan)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (santri_id, tahun, bulan) DO NOTHING`,
        [newId('sb'), santriId, tahun, bulan, nominalTagihan, status, potongan > 0]
      );
    }
  }
}

/** Bentuk empat baris event Kilatan seperti createEmptyKilatanYear pada service asli. */
async function ensureKilatanYear(
  conn: DBConnection,
  santriId: string,
  tahun: number
): Promise<void> {
  const config = await loadTarifConfig(conn);
  const existing = await rowsFrom(
    conn,
    'SELECT event FROM kilatan_bulan WHERE santri_id = ? AND tahun = ? FOR UPDATE',
    [santriId, tahun]
  );
  const existingEvents = new Set(existing.map((row) => String(row.event)));
  const eventMonths: Record<string, number> = {
    Romadhon: 3,
    Dzulhijjah: 6,
    Maulid: 9,
    'Jumadil Ula': 11,
  };
  for (const event of KATEGORI_EVENT) {
    if (existingEvents.has(event)) continue;
    const bulan = eventMonths[event] || 1;
    const ym = `${tahun}-${String(bulan).padStart(2, '0')}`;
    const tarifConfig = tarifUntukPeriode(config, ym);
    const nominalTagihan = Number(tarifConfig.event_kilatan) || 0;
    await conn.execute(
      `INSERT INTO kilatan_bulan
       (id, santri_id, tahun, event, nominal_tagihan, total_dibayar, status)
       VALUES (?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (santri_id, tahun, event) DO NOTHING`,
      [newId('kb'), santriId, tahun, event, nominalTagihan, nominalTagihan > 0 ? Status.Belum : Status.Lunas]
    );
  }
}

function parseIuranTambahan(value: unknown): Array<{ id: string; nama: string; nominal: number }> {
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value)) throw badRequest('Iuran tambahan tidak valid');
  return value.map((item) => {
    const raw = item as Record<string, unknown>;
    return {
      id: requireText(raw.id, 'Id iuran tambahan'),
      nama: requireText(raw.nama, 'Nama iuran tambahan'),
      nominal: requirePositiveInteger(raw.nominal, 'Nominal iuran tambahan'),
    };
  });
}

function totalItems(items: Array<{ nominal: number }>): number {
  return items.reduce((sum, item) => sum + item.nominal, 0);
}

/* ──────────────────────────── SYAHRIYAH ──────────────────────────── */

pembayaranRoutes.post(
  '/syahriyah',
  requireAuth,
  requireRole(...WRITE_ROLES),
  asyncHandler(async (req, res) => {
    const santriId = requireText(req.body?.santri_id, 'Santri');
    const tanggalBayar = requireDate(req.body?.tanggal_bayar, 'Tanggal bayar');
    const metode = requireOneOf(req.body?.metode ?? 'Tunai', METODE, 'Metode');
    const keterangan = typeof req.body?.keterangan === 'string' ? req.body.keterangan.trim() : '';
    const tambahan = parseIuranTambahan(req.body?.iuran_tambahan);
    const rawItems = req.body?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) throw badRequest('Pilih minimal satu bulan');

    const items = rawItems.map((raw) => {
      const item = raw as Record<string, unknown>;
      const tahun = Number(item.tahun);
      const bulan = Number(item.bulan);
      if (!Number.isInteger(tahun) || tahun < 2000) throw badRequest('Tahun tidak valid');
      if (!Number.isInteger(bulan) || bulan < 1 || bulan > 12) throw badRequest('Bulan tidak valid');
      return {
        tahun,
        bulan,
        nominal: requirePositiveInteger(item.nominal, 'Nominal pembayaran'),
        jenis: requireOneOf(item.jenis ?? 'Penuh', JENIS, 'Jenis pembayaran'),
      };
    });

    const seen = new Set<string>();
    for (const item of items) {
      const key = `${item.tahun}-${item.bulan}`;
      if (seen.has(key)) throw badRequest(`Bulan ${item.bulan}/${item.tahun} dipilih lebih dari sekali`);
      seen.add(key);
    }
    // Lock obligation rows in a stable order to reduce deadlocks between concurrent payments.
    items.sort((a, b) => a.tahun - b.tahun || a.bulan - b.bulan);

    const result = await withTransaction(async (conn) => {
      const santri = await loadSantri(conn, santriId);
      if (santri.kategori === 'Kilatan') {
        throw badRequest('Santri kategori Kilatan tidak dikenakan syahriyah bulanan');
      }
      const periods = await loadPeriods(conn, santriId);
      for (const year of [...new Set(items.map((item) => item.tahun))]) {
        await ensureSyahriyahYear(conn, santriId, String(santri.kategori), year);
      }

      for (const item of items) {
        if (!isBulanDitagihkan(String(santri.tanggal_masuk), item.tahun, item.bulan, santri.tanggal_keluar ? String(santri.tanggal_keluar) : undefined, periods)) {
          throw badRequest(`Bulan ${item.bulan}/${item.tahun} tidak ditagihkan untuk santri ini`);
        }
        const matrix = await rowsFrom(
          conn,
          'SELECT nominal_tagihan, total_dibayar FROM syahriyah_bulan WHERE santri_id = ? AND tahun = ? AND bulan = ? FOR UPDATE',
          [santriId, item.tahun, item.bulan]
        );
        if (!matrix[0]) throw badRequest(`Data tagihan ${item.bulan}/${item.tahun} tidak ditemukan`);
        const sisa = Math.max(0, Number(matrix[0].nominal_tagihan) - Number(matrix[0].total_dibayar));
        if (item.nominal > sisa) {
          throw badRequest(`Pembayaran bulan ${item.bulan}/${item.tahun} melebihi sisa tagihan`);
        }
      }

      const nomorKuitansi = await nextNomorKuitansi(conn, tahunDariTanggal(tanggalBayar));
      const id = newId('trx_s');
      const total = totalItems(items) + totalItems(tambahan);

      await conn.execute(
        `INSERT INTO transaksi_syahriyah
         (id, nomor_kuitansi, kas_id, santri_id, santri_nama, santri_nis, tanggal_bayar, metode, keterangan, iuran_tambahan, items, total_pembayaran, created_at, created_by)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
        [
          id,
          nomorKuitansi,
          santriId,
          String(santri.nama),
          String(santri.nis),
          tanggalBayar,
          metode,
          keterangan || null,
          tambahan.length ? JSON.stringify(tambahan) : null,
          JSON.stringify(items),
          total,
          req.user?.id ?? null,
        ]
      );

      const kasId = newId('k');
      const ringkasanBulan = items
        .map((item) => `${BULAN_SINGKAT[item.bulan - 1]} ${item.tahun}`)
        .join(', ');
      let kasKeterangan = `Syahriyah ${String(santri.nama)} (${ringkasanBulan})`;
      if (tambahan.length) kasKeterangan += ` + ${tambahan.map((item) => item.nama).join(', ')}`;
      if (keterangan) kasKeterangan += ` (${keterangan})`;
      await conn.execute(
        `INSERT INTO buku_kas (id, tanggal, jenis, kategori_nama, nominal, keterangan, sumber_modul, sumber_ref_id, created_at, created_by)
         VALUES (?, ?, 'Pemasukan', 'Syahriyah', ?, ?, 'syahriyah', ?, NOW(), ?)`,
        [kasId, tanggalBayar, total, kasKeterangan, id, req.user?.id ?? null]
      );
      await conn.execute('UPDATE transaksi_syahriyah SET kas_id = ? WHERE id = ?', [kasId, id]);

      for (const item of items) {
        const matrix = await rowsFrom(
          conn,
          'SELECT nominal_tagihan, total_dibayar FROM syahriyah_bulan WHERE santri_id = ? AND tahun = ? AND bulan = ?',
          [santriId, item.tahun, item.bulan]
        );
        const dibayar = Number(matrix[0].total_dibayar) + item.nominal;
        const tagihan = Number(matrix[0].nominal_tagihan);
        await conn.execute(
          'UPDATE syahriyah_bulan SET total_dibayar = ?, status = ? WHERE santri_id = ? AND tahun = ? AND bulan = ?',
          [dibayar, statusDari(tagihan, dibayar), santriId, item.tahun, item.bulan]
        );
      }

      await logActivity(
        {
          modul: 'Syahriyah',
          aksi: 'Pembayaran',
          deskripsi: `Pembayaran syahriyah ${santri.nama} (${nomorKuitansi}) Rp${total.toLocaleString('id-ID')}`,
          ref_id: id,
          userId: req.user?.id,
        },
        conn
      );

      return { id, nomor_kuitansi: nomorKuitansi, total };
    });

    res.status(201).json({ data: result });
  })
);

/* ──────────────────────────── KILATAN ──────────────────────────── */

pembayaranRoutes.post(
  '/kilatan',
  requireAuth,
  requireRole(...WRITE_ROLES),
  asyncHandler(async (req, res) => {
    const santriId = requireText(req.body?.santri_id, 'Santri');
    const tanggalBayar = requireDate(req.body?.tanggal_bayar, 'Tanggal bayar');
    const metode = requireOneOf(req.body?.metode ?? 'Tunai', METODE, 'Metode');
    const keterangan = typeof req.body?.keterangan === 'string' ? req.body.keterangan.trim() : '';
    const tambahan = parseIuranTambahan(req.body?.iuran_tambahan);
    const rawItems = req.body?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) throw badRequest('Pilih minimal satu event');

    const items = rawItems.map((raw) => {
      const item = raw as Record<string, unknown>;
      const tahun = Number(item.tahun);
      if (!Number.isInteger(tahun) || tahun < 2000) throw badRequest('Tahun tidak valid');
      return {
        tahun,
        event: requireOneOf(item.event, KATEGORI_EVENT, 'Event'),
        nominal: requirePositiveInteger(item.nominal, 'Nominal pembayaran'),
        jenis: requireOneOf(item.jenis ?? 'Penuh', JENIS, 'Jenis pembayaran'),
      };
    });

    const seen = new Set<string>();
    for (const item of items) {
      const key = `${item.tahun}-${item.event}`;
      if (seen.has(key)) throw badRequest(`Event ${item.event} ${item.tahun} dipilih lebih dari sekali`);
      seen.add(key);
    }
    // Same deterministic lock order for every request touching the same event rows.
    items.sort((a, b) => a.tahun - b.tahun || KATEGORI_EVENT.indexOf(a.event) - KATEGORI_EVENT.indexOf(b.event));

    const result = await withTransaction(async (conn) => {
      const santri = await loadSantri(conn, santriId);
      const periods = await loadPeriods(conn, santriId);
      for (const year of [...new Set(items.map((item) => item.tahun))]) {
        await ensureKilatanYear(conn, santriId, year);
      }

      for (const item of items) {
        if (isBeforeEntryEvent(String(santri.tanggal_masuk), item.tahun, item.event)) {
          throw badRequest(`Event ${item.event} ${item.tahun} terjadi sebelum santri masuk`);
        }
        const bulan = { Romadhon: 3, Dzulhijjah: 6, Maulid: 9, 'Jumadil Ula': 11 }[item.event] || 1;
        const tidakAktifPadaEvent = periods.length
          ? isBulanGapNonaktif(periods, item.tahun, bulan)
          : isAfterKeluar(santri.tanggal_keluar ? String(santri.tanggal_keluar) : undefined, item.tahun, bulan);
        if (tidakAktifPadaEvent) {
          throw badRequest(`Event ${item.event} ${item.tahun} tidak ditagihkan untuk santri ini`);
        }
        const matrix = await rowsFrom(
          conn,
          'SELECT nominal_tagihan, total_dibayar FROM kilatan_bulan WHERE santri_id = ? AND tahun = ? AND event = ? FOR UPDATE',
          [santriId, item.tahun, item.event]
        );
        if (!matrix[0]) throw badRequest(`Data tagihan event ${item.event} ${item.tahun} tidak ditemukan`);
        const sisa = Math.max(0, Number(matrix[0].nominal_tagihan) - Number(matrix[0].total_dibayar));
        if (item.nominal > sisa) throw badRequest(`Pembayaran event ${item.event} melebihi sisa tagihan`);
      }

      const nomorKuitansi = await nextNomorKuitansi(conn, tahunDariTanggal(tanggalBayar));
      const id = newId('trx_k');
      const total = totalItems(items) + totalItems(tambahan);

      await conn.execute(
        `INSERT INTO transaksi_kilatan
         (id, nomor_kuitansi, kas_id, santri_id, santri_nama, santri_nis, tanggal_bayar, metode, keterangan, iuran_tambahan, items, total_pembayaran, created_at, created_by)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?)`,
        [
          id,
          nomorKuitansi,
          santriId,
          String(santri.nama),
          String(santri.nis),
          tanggalBayar,
          metode,
          keterangan || null,
          tambahan.length ? JSON.stringify(tambahan) : null,
          JSON.stringify(items),
          total,
          req.user?.id ?? null,
        ]
      );

      const kasId = newId('k');
      const ringkasanEvent = items.map((item) => `${item.event} ${item.tahun}`).join(', ');
      let kasKeterangan = `Kilatan ${String(santri.nama)} (${ringkasanEvent})`;
      if (tambahan.length) kasKeterangan += ` + ${tambahan.map((item) => item.nama).join(', ')}`;
      if (keterangan) kasKeterangan += ` (${keterangan})`;
      await conn.execute(
        `INSERT INTO buku_kas (id, tanggal, jenis, kategori_nama, nominal, keterangan, sumber_modul, sumber_ref_id, created_at, created_by)
         VALUES (?, ?, 'Pemasukan', 'Kilatan', ?, ?, 'kilatan', ?, NOW(), ?)`,
        [kasId, tanggalBayar, total, kasKeterangan, id, req.user?.id ?? null]
      );
      await conn.execute('UPDATE transaksi_kilatan SET kas_id = ? WHERE id = ?', [kasId, id]);

      for (const item of items) {
        const matrix = await rowsFrom(
          conn,
          'SELECT nominal_tagihan, total_dibayar FROM kilatan_bulan WHERE santri_id = ? AND tahun = ? AND event = ?',
          [santriId, item.tahun, item.event]
        );
        const dibayar = Number(matrix[0].total_dibayar) + item.nominal;
        const tagihan = Number(matrix[0].nominal_tagihan);
        await conn.execute(
          'UPDATE kilatan_bulan SET total_dibayar = ?, status = ? WHERE santri_id = ? AND tahun = ? AND event = ?',
          [dibayar, statusDari(tagihan, dibayar), santriId, item.tahun, item.event]
        );
      }

      await logActivity(
        {
          modul: 'Kilatan',
          aksi: 'Pembayaran',
          deskripsi: `Pembayaran kilatan ${santri.nama} (${nomorKuitansi}) Rp${total.toLocaleString('id-ID')}`,
          ref_id: id,
          userId: req.user?.id,
        },
        conn
      );

      return { id, nomor_kuitansi: nomorKuitansi, total };
    });

    res.status(201).json({ data: result });
  })
);

/* ──────────────────────────── IURAN ──────────────────────────── */

pembayaranRoutes.post(
  '/iuran',
  requireAuth,
  requireRole(...WRITE_ROLES),
  asyncHandler(async (req, res) => {
    const iuranId = requireText(req.body?.iuran_id, 'Program iuran');
    const namaPembayar = requireText(req.body?.nama_pembayar, 'Nama pembayar');
    const tanggalBayar = requireDate(req.body?.tanggal_bayar, 'Tanggal bayar');
    const nominal = requirePositiveInteger(req.body?.nominal, 'Nominal');
    const metode = requireOneOf(req.body?.metode ?? 'Tunai', METODE, 'Metode');
    const keterangan = typeof req.body?.keterangan === 'string' ? req.body.keterangan.trim() : '';
    const tipePembayar = requireOneOf(req.body?.tipe_pembayar ?? 'umum', ['santri', 'umum'] as const, 'Tipe pembayar');
    const santriId = tipePembayar === 'santri' ? requireText(req.body?.santri_id, 'Santri') : null;

    const result = await withTransaction(async (conn) => {
      // Lock master iuran so concurrent payments for the same program are
      // serialized before checking the accumulated amount paid by this payer.
      const master = await rowsFrom(conn, 'SELECT * FROM master_iuran WHERE id = ? FOR UPDATE', [iuranId]);
      if (!master[0]) throw notFound('Program iuran tidak ditemukan');
      if (master[0].status !== 'Aktif') throw badRequest('Program iuran tidak aktif');

      let periodeBulan: string | null = null;
      let periodeTahun: number | null = null;
      if (master[0].jenis_periode === 'bulanan') {
        const raw = req.body?.periode_bulan;
        if (typeof raw !== 'string' || !/^\\d{4}-(0[1-9]|1[0-2])$/.test(raw)) {
          throw badRequest('Periode bulan wajib diisi (YYYY-MM)');
        }
        periodeBulan = raw;
        periodeTahun = Number(raw.slice(0, 4));
        if (periodeTahun < 2000) throw badRequest('Periode bulan tidak valid');
      } else if (master[0].jenis_periode === 'tahunan') {
        periodeTahun = Number(req.body?.periode_tahun);
        if (!Number.isInteger(periodeTahun) || periodeTahun < 2000) throw badRequest('Periode tahun wajib diisi');
      }

      // Mirror the original iuranPembayaranService business rule:
      // payments are installments, but their accumulated amount may never
      // exceed the program's default nominal for the same payer + period.
      const periodeConditions: string[] = [];
      const periodeParams: unknown[] = [];
      if (master[0].jenis_periode === 'bulanan') {
        periodeConditions.push('periode_bulan = ?');
        periodeParams.push(periodeBulan);
      } else if (master[0].jenis_periode === 'tahunan') {
        periodeConditions.push('periode_tahun = ?');
        periodeParams.push(periodeTahun);
      }

      const payerCondition = tipePembayar === 'santri'
        ? "tipe_pembayar = 'santri' AND santri_id = ?"
        : "tipe_pembayar <> 'santri' AND LOWER(TRIM(nama_pembayar)) = LOWER(TRIM(?))";
      const payerValue = tipePembayar === 'santri' ? santriId : namaPembayar;
      const paidRows = await rowsFrom(
        conn,
        `SELECT COALESCE(SUM(nominal), 0) AS total_dibayar
         FROM iuran_pembayaran
         WHERE iuran_id = ? AND ${payerCondition}
         ${periodeConditions.length ? `AND ${periodeConditions.join(' AND ')}` : ''}`,
        [iuranId, payerValue, ...periodeParams]
      );
      const sudahDibayar = Number(paidRows[0]?.total_dibayar || 0);
      const nominalDefault = Number(master[0].nominal_default || 0);
      if (nominalDefault > 0) {
        const sisa = Math.max(0, nominalDefault - sudahDibayar);
        if (sisa <= 0) throw badRequest('Iuran untuk periode ini sudah lunas');
        if (nominal > sisa) {
          throw badRequest(`Pembayaran melebihi sisa tagihan iuran (sisa Rp ${sisa.toLocaleString('id-ID')})`);
        }
      }

      const id = newId('iur');
      const periodeLabel =
        master[0].jenis_periode === 'bulanan'
          ? periodeBulan
          : master[0].jenis_periode === 'tahunan'
            ? String(periodeTahun)
            : 'sekali';
      const keteranganKas = `Iuran ${String(master[0].nama)} — ${namaPembayar} (${periodeLabel})${keterangan ? ` — ${keterangan}` : ''}`;

      await conn.execute(
        `INSERT INTO iuran_pembayaran
         (id, iuran_id, iuran_nama, tipe_pembayar, santri_id, nama_pembayar, periode_bulan, periode_tahun, nominal, tanggal_bayar, metode, keterangan, kas_id, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NOW(), ?)`,
        [id, iuranId, String(master[0].nama), tipePembayar, santriId, namaPembayar, periodeBulan, periodeTahun, nominal, tanggalBayar, metode, keterangan || null, req.user?.id ?? null]
      );

      const kasId = newId('k');
      await conn.execute(
        `INSERT INTO buku_kas (id, tanggal, jenis, kategori_nama, nominal, keterangan, sumber_modul, sumber_ref_id, created_at, created_by)
         VALUES (?, ?, 'Pemasukan', 'Iuran', ?, ?, 'iuran', ?, NOW(), ?)`,
        [kasId, tanggalBayar, nominal, keteranganKas, id, req.user?.id ?? null]
      );
      await conn.execute('UPDATE iuran_pembayaran SET kas_id = ? WHERE id = ?', [kasId, id]);

      await logActivity(
        {
          modul: 'Iuran',
          aksi: 'Pembayaran',
          deskripsi: `Pembayaran iuran ${master[0].nama} — ${namaPembayar} Rp${nominal.toLocaleString('id-ID')}`,
          ref_id: id,
          userId: req.user?.id,
        },
        conn
      );

      return { id, total: nominal };
    });

    res.status(201).json({ data: result });
  })
);

/* ──────────────────────────── BATALKAN ──────────────────────────── */

function parseItems(value: unknown): Row[] {
  if (Array.isArray(value)) return value as Row[];
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as Row[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

const PEMBAYARAN_MODUL = {
  syahriyah: {
    tabel: 'transaksi_syahriyah',
    matriks: 'syahriyah_bulan',
    kategori: 'Syahriyah',
    modulAudit: 'Syahriyah' as const,
    kunci: (item: Row) => ({ field: 'bulan', value: Number(item.bulan), tahun: Number(item.tahun) }),
  },
  kilatan: {
    tabel: 'transaksi_kilatan',
    matriks: 'kilatan_bulan',
    kategori: 'Kilatan',
    modulAudit: 'Kilatan' as const,
    kunci: (item: Row) => ({ field: 'event', value: String(item.event), tahun: Number(item.tahun) }),
  },
  iuran: {
    tabel: 'iuran_pembayaran',
    matriks: '',
    kategori: 'Iuran',
    modulAudit: 'Iuran' as const,
    kunci: () => ({ field: '', value: '', tahun: 0 }),
  },
};

pembayaranRoutes.post(
  '/:modul/:id/batalkan',
  requireAuth,
  requireRole(...WRITE_ROLES),
  asyncHandler(async (req, res) => {
    const modul = req.params.modul;
    const config = PEMBAYARAN_MODUL[modul as keyof typeof PEMBAYARAN_MODUL];
    if (!config) throw notFound('Modul pembayaran tidak ditemukan');
    const id = req.params.id;

    await withTransaction(async (conn) => {
      const transaksi = await rowsFrom(conn, `SELECT * FROM \`${config.tabel}\` WHERE id = ? FOR UPDATE`, [id]);
      const record = transaksi[0];
      if (!record) throw notFound('Pembayaran tidak ditemukan atau sudah dibatalkan');

      if (config.matriks) {
        const items = parseItems(record.items);
        for (const item of items) {
          const key = config.kunci(item);
          const matrix = await rowsFrom(
            conn,
            `SELECT nominal_tagihan, total_dibayar FROM \`${config.matriks}\`
             WHERE santri_id = ? AND tahun = ? AND \`${key.field}\` = ? FOR UPDATE`,
            [record.santri_id, key.tahun, key.value]
          );
          if (!matrix[0]) throw badRequest('Data matriks terkait tidak ditemukan; pembatalan dibatalkan');
          const dibayar = Math.max(0, Number(matrix[0].total_dibayar) - Number(item.nominal));
          const tagihan = Number(matrix[0].nominal_tagihan);
          await conn.execute(
            `UPDATE \`${config.matriks}\` SET total_dibayar = ?, status = ?
             WHERE santri_id = ? AND tahun = ? AND \`${key.field}\` = ?`,
            [dibayar, statusDari(tagihan, dibayar), record.santri_id, key.tahun, key.value] as any[]
          );
        }
      }

      const kas = await rowsFrom(conn, 'SELECT id FROM buku_kas WHERE sumber_modul = ? AND sumber_ref_id = ?', [modul, id]);
      if (!kas[0]) throw badRequest('Entri kas terkait tidak ditemukan; pembatalan dibatalkan');
      await conn.execute('DELETE FROM buku_kas WHERE sumber_modul = ? AND sumber_ref_id = ?', [modul, id]);
      await conn.execute(`DELETE FROM \`${config.tabel}\` WHERE id = ?`, [id]);

      await logActivity(
        {
          modul: config.modulAudit,
          aksi: 'Pembatalan',
          deskripsi: `Membatalkan pembayaran ${config.kategori} ${String(record.nama_pembayar || record.santri_nama || '')}`,
          ref_id: id,
          userId: req.user?.id,
        },
        conn
      );
    });

    // Counter kuitansi sengaja TIDAK dikembalikan.
    res.json({ data: { ok: true } });
  })
);

pembayaranRoutes.get(
  '/riwayat',
  requireAuth,
  asyncHandler(async (req, res) => {
    const modul = req.params.modul || String(req.query.modul || 'syahriyah');
    const config = PEMBAYARAN_MODUL[modul as keyof typeof PEMBAYARAN_MODUL];
    if (!config) throw notFound('Modul pembayaran tidak ditemukan');
    const tahun = Number(req.query.tahun) || new Date().getFullYear();
    const rows = await query<Rows>(
      `SELECT * FROM \`${config.tabel}\` WHERE YEAR(tanggal_bayar) = ? ORDER BY tanggal_bayar DESC LIMIT 500`,
      [tahun]
    );
    res.json({ data: rows });
  })
);
