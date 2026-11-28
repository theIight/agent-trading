import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { incrementalVacuumOrderflow, legacyOrderflowTables, openDb, openReadonlyDb, ORDERFLOW_TABLES } from '../apps/server/src/db/index.ts';
import { DbBackup, backupFileName, backupsToDelete, needsCatchUp } from '../apps/server/src/db/backup.ts';
import { ArtifactCleaner, artifactId, staleArtifacts } from '../apps/server/src/analysis/artifactCleanup.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wca-storage-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const tablesIn = (db: Database.Database, schema: string) =>
  (db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(r => r.name);

describe('DB order flow tách file (ATTACH)', () => {
  it('bảng order flow nằm ở file orderflow.db, không ở DB chính; truy vấn không ghi schema vẫn chạy', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'a-'));
    const db = openDb(path.join(dir, 'app.db'));
    for (const t of ORDERFLOW_TABLES) {
      expect(tablesIn(db, 'of')).toContain(t);
      expect(tablesIn(db, 'main')).not.toContain(t);
    }
    expect(tablesIn(db, 'main')).toContain('analyses');
    db.prepare('INSERT INTO big_trades (symbol, t, price, qty, side) VALUES (?, ?, ?, ?, ?)').run('BTCUSDT', 1, 100, 2, 'buy');
    expect(db.prepare('SELECT COUNT(*) AS n FROM of.big_trades').get()).toEqual({ n: 1 });
    expect(db.pragma('of.auto_vacuum', { simple: true })).toBe(2); // INCREMENTAL
    expect(db.pragma('of.page_size', { simple: true })).toBe(16384);
    expect(db.pragma('of.journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('synchronous', { simple: true })).toBe(1); // NORMAL
    expect(fs.existsSync(path.join(dir, 'orderflow.db'))).toBe(true);
    expect(legacyOrderflowTables(db)).toEqual([]);
    expect(() => incrementalVacuumOrderflow(db)).not.toThrow();
    db.close();

    const ro = openReadonlyDb(path.join(dir, 'app.db'));
    expect(ro.prepare('SELECT COUNT(*) AS n FROM big_trades').get()).toEqual({ n: 1 });
    expect(() => ro.prepare('DELETE FROM big_trades').run()).toThrow(/readonly/);
    ro.close();
  });

  it('orderflowPath tuỳ chỉnh + :memory:', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'b-'));
    const db = openDb(path.join(dir, 'app.db'), { orderflowPath: path.join(dir, 'sub', 'of.db') });
    expect(fs.existsSync(path.join(dir, 'sub', 'of.db'))).toBe(true);
    db.close();
    const mem = openDb(':memory:');
    expect(tablesIn(mem, 'of')).toContain('book_samples');
    mem.close();
  });

  it('DB cũ còn bảng order flow có dữ liệu trong main → legacyOrderflowTables báo', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'c-'));
    const file = path.join(dir, 'app.db');
    const old = new Database(file);
    old.exec('CREATE TABLE book_samples (symbol TEXT NOT NULL, t INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (symbol, t)) WITHOUT ROWID');
    old.exec('CREATE TABLE big_trades (symbol TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, qty REAL NOT NULL, side TEXT NOT NULL)');
    old.prepare('INSERT INTO book_samples VALUES (?, ?, ?)').run('BTCUSDT', 1, '{}');
    old.close();
    const db = openDb(file);
    expect(legacyOrderflowTables(db)).toEqual(['book_samples']); // big_trades rỗng → không báo
    db.close();
  });
});

describe('sao lưu DB', () => {
  const day = (iso: string) => Date.parse(`${iso}T12:00:00Z`);

  it('tên file theo ngày UTC, giữ N bản mới nhất, bỏ qua file lạ', () => {
    expect(backupFileName(day('2026-11-28'))).toBe('app-20261128.db');
    const names = ['app-20261120.db', 'app-20261125.db', 'note.txt', 'app-20261127.db', 'app-20261128.db.tmp'];
    expect(backupsToDelete(names, 2)).toEqual(['app-20261120.db']);
    expect(backupsToDelete(names, 7)).toEqual([]);
  });

  it('chạy bù khi chưa có bản nào hoặc bản mới nhất cũ hơn 24h', () => {
    expect(needsCatchUp([], day('2026-11-28'))).toBe(true);
    expect(needsCatchUp(['app-20261127.db'], day('2026-11-28'))).toBe(false);
    expect(needsCatchUp(['app-20261125.db'], day('2026-11-28'))).toBe(true);
  });

  it('runOnce sao lưu schema main (không gồm order flow), xoá bản cũ', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'd-'));
    const db = openDb(path.join(dir, 'app.db'));
    db.prepare(`INSERT INTO analyses (id, symbol, primary_tf, tfs, status, created_at) VALUES ('x', 'BTCUSDT', '1h', '[]', 'DONE', 1)`).run();
    db.prepare('INSERT INTO big_trades (symbol, t, price, qty, side) VALUES (?, ?, ?, ?, ?)').run('BTCUSDT', 1, 100, 2, 'buy');
    const bdir = path.join(dir, 'backups');
    fs.mkdirSync(bdir);
    for (const d of ['20261101', '20261102']) fs.writeFileSync(path.join(bdir, `app-${d}.db`), '');
    const logs: string[] = [];
    const backup = new DbBackup({ db, dir: bdir, keep: 2, minuteUtc: 0, now: () => day('2026-11-28'), log: m => logs.push(m) });
    const file = await backup.runOnce();
    expect(file).toBe(path.join(bdir, 'app-20261128.db'));
    expect(fs.readdirSync(bdir).sort()).toEqual(['app-20261102.db', 'app-20261128.db']);
    const copy = new Database(file!, { readonly: true });
    expect(copy.prepare('SELECT id FROM analyses').all()).toEqual([{ id: 'x' }]);
    expect(tablesIn(copy, 'main')).not.toContain('big_trades');
    copy.close();
    db.close();
    expect(logs.join('\n')).toMatch(/app-20261128\.db/);
  });

  it('lỗi sao lưu → trả null, gửi thông báo, không throw', async () => {
    const db = openDb(':memory:');
    const notes: string[] = [];
    const blocker = path.join(tmp, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const backup = new DbBackup({ db, dir: blocker, keep: 7, minuteUtc: 0, notify: t => void notes.push(t) });
    expect(await backup.runOnce()).toBeNull();
    expect(notes[0]).toMatch(/lỗi sao lưu/);
    db.close();
  });
});

describe('dọn file tạm của phân tích', () => {
  const A = '00859893-601a-423a-a509-a2bc203fb3f9';
  const B = '010d1724-d900-4cd9-a008-b606c4d0750b';
  const NOW = 1_800_000_000_000;
  const H = 3_600_000;

  it('id từ tên file', () => {
    expect(artifactId(`${A}.png`)).toBe(A);
    expect(artifactId(`${A}-orderflow.json`)).toBe(A);
    expect(artifactId(`${A}-bookmap-htf.png`)).toBe(A);
    expect(artifactId('readme.txt')).toBeNull();
    expect(artifactId(`${A}x.png`)).toBeNull();
  });

  it('chỉ xoá file cũ hơn hạn của phân tích không còn chạy; retainH 0 = tắt', () => {
    const entries = [
      { name: `${A}.png`, mtimeMs: NOW - 30 * H },
      { name: `${A}-orderflow.json`, mtimeMs: NOW - 30 * H },
      { name: `${A}-bookmap-ltf.png`, mtimeMs: NOW - 2 * H }, // còn mới
      { name: `${B}.png`, mtimeMs: NOW - 30 * H }, // đang chạy
      { name: 'other.txt', mtimeMs: NOW - 99 * H }, // tên lạ
    ];
    const statusOf = (id: string) => (id === B ? ('RUNNING' as const) : id === A ? ('DONE' as const) : null);
    expect(staleArtifacts(entries, statusOf, NOW, 24)).toEqual([`${A}.png`, `${A}-orderflow.json`]);
    expect(staleArtifacts(entries, () => null, NOW, 24)).toEqual([`${A}.png`, `${A}-orderflow.json`, `${B}.png`]);
    expect(staleArtifacts(entries, statusOf, NOW, 0)).toEqual([]);
  });

  it('ArtifactCleaner xoá file trên đĩa', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'e-'));
    const old = path.join(dir, `${A}.png`);
    const fresh = path.join(dir, `${B}.png`);
    fs.writeFileSync(old, 'x');
    fs.writeFileSync(fresh, 'y');
    const past = new Date(Date.now() - 48 * H);
    fs.utimesSync(old, past, past);
    const n = new ArtifactCleaner({ dir, retainH: 24, statusOf: () => 'DONE' }).runOnce();
    expect(n).toBe(1);
    expect(fs.readdirSync(dir)).toEqual([`${B}.png`]);
  });
});

describe('migrate order flow cũ sang DB riêng', () => {
  function legacyDb(dir: string): string {
    const file = path.join(dir, 'app.db');
    const old = new Database(file);
    old.exec('CREATE TABLE book_samples (symbol TEXT NOT NULL, t INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (symbol, t)) WITHOUT ROWID');
    old.exec('CREATE TABLE big_trades (symbol TEXT NOT NULL, t INTEGER NOT NULL, price REAL NOT NULL, qty REAL NOT NULL, side TEXT NOT NULL)');
    old.exec('CREATE TABLE open_interest (symbol TEXT NOT NULL, t INTEGER NOT NULL, oi REAL NOT NULL, PRIMARY KEY (symbol, t)) WITHOUT ROWID');
    const ins = old.prepare('INSERT INTO book_samples VALUES (?, ?, ?)');
    for (let i = 0; i < 25; i++) {
      for (const sym of ['BTCUSDT', 'ETHUSDT']) {
        ins.run(sym, 1000 + i * 10, JSON.stringify({ t: 1000 + i * 10, mid: 100, bids: [[34000, 1.5], [99, 0], [99.5, 2]], asks: [[101, 3]], coverLow: 90 }));
      }
    }
    old.prepare('INSERT INTO big_trades VALUES (?, ?, ?, ?, ?)').run('BTCUSDT', 5, 100, 9, 'sell');
    old.prepare('INSERT INTO open_interest VALUES (?, ?, ?)').run('BTCUSDT', 5, 123);
    old.close();
    return file;
  }

  it('dry run không sửa gì, chạy thật chép đủ + mã hoá lại + xoá bảng cũ', async () => {
    const { migrateOrderflow } = await import('../apps/server/src/db/orderflowMigrate.ts');
    const { decodeSample } = await import('../apps/server/src/orderflow/sampleCodec.ts');
    const dir = fs.mkdtempSync(path.join(tmp, 'm-'));
    const db = openDb(legacyDb(dir));

    const dry = migrateOrderflow(db, { dryRun: true });
    expect(dry.tables.map(t => [t.table, t.rows])).toEqual([['book_samples', 50], ['big_trades', 1], ['open_interest', 1]]);
    expect(legacyOrderflowTables(db)).toEqual(['book_samples', 'big_trades', 'open_interest']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM of.book_samples').get()).toEqual({ n: 0 });

    const logs: string[] = [];
    const rep = migrateOrderflow(db, { batch: 7, log: m => logs.push(m) });
    expect(rep.tables[0]!.rows).toBe(50);
    expect(legacyOrderflowTables(db)).toEqual([]);
    expect(tablesIn(db, 'main')).not.toContain('book_samples');
    // Truy vấn không ghi schema giờ rơi vào DB order flow.
    const rows = db.prepare(`SELECT symbol, t, data FROM book_samples ORDER BY symbol, t`).all() as { symbol: string; t: number; data: Buffer }[];
    expect(rows).toHaveLength(50);
    expect(Buffer.isBuffer(rows[0]!.data)).toBe(true);
    expect(decodeSample(rows[0]!.data)).toEqual({ t: 1000, mid: 100, bids: [[34000, 1.5], [99, 0], [99.5, 2]], asks: [[101, 3]], coverLow: 90 }); // giữ nguyên, kể cả qty 0
    expect(db.prepare('SELECT * FROM big_trades').all()).toEqual([{ symbol: 'BTCUSDT', t: 5, price: 100, qty: 9, side: 'sell' }]);
    expect(db.prepare('SELECT oi FROM open_interest').get()).toEqual({ oi: 123 });
    expect(logs.some(l => l.includes('VACUUM'))).toBe(true);

    // Chạy lại: không còn gì để chuyển.
    expect(migrateOrderflow(db).tables).toEqual([]);
    db.close();
  });
});
