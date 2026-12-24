import type { Db } from "./db.ts";
import type { Listed } from "./guard.ts";

// What Skyvault knows about each file in Shade: size, last change, whether we have it, and when we last read it in full.
// Filled from the listing the Rename Guard already makes every night, so it costs nothing extra.

const latest = (db: Db, drive: number) => db.get(`indexed.${drive}`, 0);
export const indexed = (db: Db, drive: number) => latest(db, drive) > 0;

export async function saveIndex(db: Db, drive: number, shade: Map<string, Listed>, notHere: Set<string>, steadyDates: boolean, stamp: number) {
  stamp = Math.max(stamp, latest(db, drive) + 1); // Each listing gets its own mark, so files gone from Shade stop counting
  const q = `INSERT INTO files(drive,path,size,time,here,seen,checked_at) VALUES(?,?,?,?,?,?,0) ON CONFLICT(drive,path) DO UPDATE SET
    checked_at=CASE WHEN files.size=excluded.size ${steadyDates ? "AND files.time=excluded.time" : ""} THEN files.checked_at ELSE 0 END,
    size=excluded.size, time=excluded.time, here=excluded.here, seen=excluded.seen`;
  let rows: any[][] = [];
  const flush = async () => { db.bulk(q, rows); rows = []; await new Promise((r) => setImmediate(r)); }; // Lets the page keep answering
  for (const [path, f] of shade) { rows.push([drive, path, f.size, f.time, notHere.has(path) ? 0 : 1, stamp]); if (rows.length >= 5000) await flush(); }
  await flush();
  db.set(`indexed.${drive}`, stamp);
}
export function markHere(db: Db, drive: number, only: string[] | null) {
  if (only) db.bulk("UPDATE files SET here=1 WHERE drive=? AND path=?", only.map((p) => [drive, p]));
  else db.run("UPDATE files SET here=1 WHERE drive=? AND seen=?", drive, latest(db, drive));
}
export const markRead = (db: Db, drive: number, paths: string[], at: number) => db.bulk("UPDATE files SET checked_at=? WHERE drive=? AND path=?", paths.map((p) => [at, drive, p]));
export const sizeOf = (db: Db, drive: number, path: string): number => db.one("SELECT size FROM files WHERE drive=? AND path=?", drive, path)?.size ?? 0;

// The files that have waited longest go first, so every file gets its turn. A file bigger than the whole budget still goes when it's first in line.
export function pickDeep(db: Db, drive: number, budget: number, exists: (p: string) => boolean): string[] {
  const out: string[] = []; let left = budget;
  for (const f of db.all("SELECT path, size FROM files WHERE drive=? AND seen=? AND here=1 AND size>=0 ORDER BY checked_at, random() LIMIT 20000", drive, latest(db, drive))) {
    if (out.length && f.size > left) continue;
    if (!exists(f.path)) continue;
    out.push(f.path); left -= f.size;
    if (left <= 0 || out.length >= 5000) break;
  }
  return out;
}
// Five random files for the restore drill, inside a size budget. If everything is huge, the smallest file.
export function pickDrill(db: Db, drive: number, budget: number, exists: (p: string) => boolean): string[] {
  const seen = latest(db, drive), out: string[] = []; let left = budget;
  for (const f of db.all("SELECT path, size FROM files WHERE drive=? AND seen=? AND here=1 AND size>0 AND size<=? ORDER BY random() LIMIT 200", drive, seen, budget)) {
    if (f.size > left || !exists(f.path)) continue;
    out.push(f.path); left -= f.size;
    if (out.length === 5) break;
  }
  if (!out.length) { const f = db.one("SELECT path FROM files WHERE drive=? AND seen=? AND here=1 AND size>0 ORDER BY size LIMIT 1", drive, seen); if (f && exists(f.path)) out.push(f.path); }
  return out;
}
export function coverage(db: Db, drive: number): { files: number; bytes: number; readFiles: number; readBytes: number } | null {
  if (!indexed(db, drive)) return null;
  const r = db.one("SELECT COUNT(*) f, SUM(MAX(size,0)) b, SUM(checked_at>0) rf, SUM(CASE WHEN checked_at>0 THEN MAX(size,0) ELSE 0 END) rb FROM files WHERE drive=? AND seen=?", drive, latest(db, drive))!;
  return { files: r.f ?? 0, bytes: r.b ?? 0, readFiles: r.rf ?? 0, readBytes: r.rb ?? 0 };
}

// ---------- Cold footage ----------
// "Cold" means the file hasn't been CHANGED in that long. Shade doesn't tell rclone when somebody last watched it.

export type Months = 6 | 12 | 24;
export function monthsAgo(m: number, now: number): number { const d = new Date(now); const day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() - m); d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return d.getTime(); }
const on = (db: Db) => db.all("SELECT id, label, size_only FROM drives WHERE enabled=1 ORDER BY id").filter((d) => indexed(db, d.id));

export function coldTotals(db: Db, now: number) {
  const t = { files: 0, bytes: 0, ages: [6, 12, 24].map((months) => ({ months, files: 0, bytes: 0 })), asOf: 0, unsteady: false };
  for (const d of on(db)) {
    const seen = latest(db, d.id);
    t.asOf = t.asOf ? Math.min(t.asOf, seen) : seen; t.unsteady ||= !!d.size_only;
    const all = db.one("SELECT COUNT(*) f, SUM(MAX(size,0)) b FROM files WHERE drive=? AND seen=?", d.id, seen)!;
    t.files += all.f; t.bytes += all.b ?? 0;
    for (const a of t.ages) { const r = db.one("SELECT COUNT(*) f, SUM(MAX(size,0)) b FROM files WHERE drive=? AND seen=? AND time<?", d.id, seen, monthsAgo(a.months, now))!; a.files += r.f; a.bytes += r.b ?? 0; }
  }
  return t;
}
export type Folder = { drive: number; driveLabel: string; name: string; path: string; more: boolean; files: number; bytes: number; coldFiles: number; coldBytes: number; newest: number; hereBytes: number; readBytes: number };
// One row per folder at this level, biggest cold pile first.
export function coldFolders(db: Db, months: Months, now: number, drive?: number, at = ""): Folder[] {
  const cut = monthsAgo(months, now), base = at.replace(/^\/+|\/+$/g, ""), pre = base ? base + "/" : "", out: Folder[] = [];
  for (const d of on(db).filter((x) => drive === undefined || x.id === drive)) {
    for (const r of db.all(`SELECT CASE WHEN instr(rest,'/')>0 THEN substr(rest,1,instr(rest,'/')-1) ELSE '' END name, COUNT(*) f, SUM(b) b, SUM(time<?) cf, SUM(CASE WHEN time<? THEN b ELSE 0 END) cb, MAX(time) newest,
        SUM(CASE WHEN here=1 THEN b ELSE 0 END) hb, SUM(CASE WHEN checked_at>0 THEN b ELSE 0 END) rb, MAX(instr(substr(rest,instr(rest,'/')+1),'/')>0) more
      FROM (SELECT substr(path,?) rest, MAX(size,0) b, time, here, checked_at FROM files WHERE drive=? AND seen=? AND substr(path,1,?)=?) GROUP BY name HAVING cf>0`, cut, cut, [...pre].length + 1, d.id, latest(db, d.id), [...pre].length, pre))
      out.push({ drive: d.id, driveLabel: d.label, name: r.name || "Files Not in a Folder", path: r.name ? pre + r.name : base, more: !!r.name && !!r.more, files: r.f, bytes: r.b, coldFiles: r.cf, coldBytes: r.cb, newest: r.newest, hereBytes: r.hb, readBytes: r.rb });
  }
  return out.sort((a, b) => b.coldBytes - a.coldBytes);
}
// A folder named =HYPERLINK(...) must not run when somebody opens this in Excel.
const cell = (v: string | number) => { const s = String(v); return `"${(/^[=+\-@\t\r]/.test(s) && typeof v === "string" ? "'" + s : s).replaceAll('"', '""')}"`; };
export function coldCsv(rows: Folder[], months: Months): string {
  const day = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }, gb = (n: number) => (n / 1e9).toFixed(2), pc = (a: number, b: number) => (b ? Math.floor((a / b) * 100) : 100);
  return [["Drive", "Folder", "Files", "Size (GB)", `Files Unchanged ${months} Months`, `Size Unchanged ${months} Months (GB)`, "Newest Change", "Backed Up (%)", "Read in Full (%)"], ...rows.map((r) => [r.driveLabel, r.path || r.name, r.files, gb(r.bytes), r.coldFiles, gb(r.coldBytes), day(r.newest), pc(r.hereBytes, r.bytes), pc(r.readBytes, r.bytes)])].map((l) => l.map(cell).join(",")).join("\r\n") + "\r\n";
}
