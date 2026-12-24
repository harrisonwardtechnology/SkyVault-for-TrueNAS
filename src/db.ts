import { DatabaseSync } from "node:sqlite";
import { closeSync, mkdirSync, openSync, chmodSync, existsSync } from "node:fs";
import { dirname } from "node:path";

// One SQLite file holds everything Skyvault knows. Secrets inside it are sealed (see seal.ts).

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, sealed TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS drives (
  id INTEGER PRIMARY KEY, label TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, drive_id TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1, size_only INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, drive INTEGER NOT NULL REFERENCES drives(id), kind TEXT NOT NULL, status TEXT NOT NULL,
  queued_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, attempt INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0, matched INTEGER NOT NULL DEFAULT 0, missing INTEGER NOT NULL DEFAULT 0,
  differ INTEGER NOT NULL DEFAULT 0, gone INTEGER NOT NULL DEFAULT 0, replaced INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS runs_status ON runs(status, id);
CREATE TABLE IF NOT EXISTS run_files (id INTEGER PRIMARY KEY, run INTEGER NOT NULL REFERENCES runs(id), path TEXT NOT NULL, problem TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY, code TEXT NOT NULL, subject TEXT NOT NULL, severity TEXT NOT NULL,
  opened_at INTEGER NOT NULL, resolved_at INTEGER, acked_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_open ON alerts(code, subject) WHERE resolved_at IS NULL;
CREATE TABLE IF NOT EXISTS sends (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, channel TEXT NOT NULL, code TEXT NOT NULL, ok INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, actor TEXT NOT NULL, expires_at INTEGER NOT NULL, ended_at INTEGER);
CREATE TABLE IF NOT EXISTS push (id TEXT PRIMARY KEY, sealed TEXT NOT NULL, actor TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS passkeys (id INTEGER PRIMARY KEY, cred_id TEXT NOT NULL UNIQUE, rp_id TEXT NOT NULL, public_key TEXT NOT NULL, counter INTEGER NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, removed_at INTEGER);
CREATE TABLE IF NOT EXISTS files (drive INTEGER NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, time INTEGER NOT NULL, here INTEGER NOT NULL, seen INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(drive, path)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS drills (id INTEGER PRIMARY KEY, run INTEGER NOT NULL, drive INTEGER NOT NULL, batch INTEGER NOT NULL, at INTEGER NOT NULL, ok INTEGER NOT NULL, bytes INTEGER NOT NULL, ms INTEGER NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS space (day INTEGER PRIMARY KEY, used INTEGER NOT NULL, total INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
`;

export type Row = Record<string, any>;
export type Db = ReturnType<typeof openDb>;

export function openDb(file: string) {
  if (file !== ":memory:") {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (!existsSync(file)) closeSync(openSync(file, "wx", 0o600));
    chmodSync(file, 0o600);
  }
  const sql = new DatabaseSync(file);
  sql.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  sql.exec(SCHEMA);
  // Added after the first version. ticket: 0 not sent to the helpdesk, 1 ticket open, 2 ticket closed.
  if (!(sql.prepare("PRAGMA table_info(alerts)").all() as Row[]).some((c) => c.name === "ticket")) sql.exec("ALTER TABLE alerts ADD COLUMN ticket INTEGER NOT NULL DEFAULT 0");
  const all = (q: string, ...a: any[]) => sql.prepare(q).all(...a) as Row[];
  const one = (q: string, ...a: any[]) => sql.prepare(q).get(...a) as Row | undefined;
  const run = (q: string, ...a: any[]) => sql.prepare(q).run(...a);
  return {
    all, one, run,
    // Many rows in one go. All of them land, or none do.
    bulk(q: string, rows: any[][]) {
      if (!rows.length) return;
      const st = sql.prepare(q);
      sql.exec("BEGIN");
      try { for (const r of rows) st.run(...r); sql.exec("COMMIT"); } catch (e) { sql.exec("ROLLBACK"); throw e; }
    },
    close: () => sql.close(),
    get<T>(key: string, fallback: T): T {
      const r = one("SELECT value FROM settings WHERE key=?", key);
      return r ? (JSON.parse(r.value) as T) : fallback;
    },
    set(key: string, value: unknown) {
      run("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, JSON.stringify(value));
    },
    audit(actor: string, action: string, detail = "") {
      run("INSERT INTO audit(at,actor,action,detail) VALUES(?,?,?,?)", Date.now(), actor, action, detail.slice(0, 200));
    },
    // Every list is 15 per page.
    page(table: "runs" | "alerts" | "audit" | "drills", page: number, where = "1=1", ...args: any[]) {
      const total = one(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`, ...args)!.n as number;
      const pages = Math.max(1, Math.ceil(total / 15));
      const p = Math.min(Math.max(1, page), pages);
      return { page: p, pages, total, items: all(`SELECT * FROM ${table} WHERE ${where} ORDER BY id DESC LIMIT 15 OFFSET ?`, ...args, (p - 1) * 15) };
    },
  };
}
