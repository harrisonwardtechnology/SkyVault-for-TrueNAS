import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, utimesSync, writeFileSync, unlinkSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Db, Row } from "./db.ts";
import type { Vault } from "./seal.ts";
import type { Alerts } from "./alerts.ts";
import { parseListing, survey, type Listed, type Survey } from "./guard.ts";
import { argv, start, type Handle, type Reason, type Stats } from "./rclone.ts";
import { clean, restore, scratch, type Restored } from "./drill.ts";
import { indexed, markHere, markRead, pickDeep, pickDrill, saveIndex, sizeOf } from "./index.ts";
import { createSpeed, getLine, type Remote } from "./speed.ts";
import { bwlimit, getDrill, getPlan, nextAt, nextMonthly } from "./settings.ts";

// Runs one job at a time: copy, then check. Nothing here can delete a backup or touch the original.
// "move" puts a backed-up file in its new folder after a person says so. It never writes over anything.

export type Dirs = { backup: string; run: string };
export type Kind = "trial" | "copy" | "move" | "check" | "deep" | "drill";
// Files the next deep check has to read. "only" skips the usual rotation. "second" means they already failed once.
type Must = { files: string[]; only: boolean; second: boolean };
const DRILL_BYTES = 20e9;
export type Held = { files: number; bytes: number; from: string; to: string; at: number };
type Live = { run: number; drive: number; kind: Kind; stats: Stats | null; startedAt: number; movedAt: number; handle: Handle };
const RETRY_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];
const MARKER = ".skyvault-target";
const HOUR = 3_600_000;

export type Engine = ReturnType<typeof createEngine>;
export function createEngine(db: Db, vault: Vault, alerts: Alerts, bin: string, dirs: Dirs, now: () => number = Date.now, speedWait?: { settle: number; measure: number }) {
  const speed = createSpeed(db, now, speedWait), limits = () => bwlimit(getPlan(db), getLine(db)?.bps);
  let refreshed = 0, live: Live | null = null, timer: NodeJS.Timeout | undefined, busy = false, ticking = false, closing = false;

  // The settings rclone needs live in memory-backed storage (/run), never on the pool.
  function configFor(driveId: string, apiKey = vault.get("shade_key") ?? "", name = "shade"): string {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(driveId) || !/^[\x21-\x7e]{8,500}$/.test(apiKey)) throw new Error("bad_connection");
    const file = join(dirs.run, `${name}.conf`);
    writeFileSync(file, `[shade]\ntype = shade\ndrive_id = ${driveId}\napi_key = ${apiKey}\n`, { mode: 0o600 });
    return file;
  }
  const dest = (d: Row) => join(dirs.backup, "drives", d.slug);

  async function disk() {
    try {
      const s = await statfs(dirs.backup);
      const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
      return { ok: true, total, free, used: total - free, percent: total ? Math.round(((total - free) / total) * 100) : 0 };
    } catch { return { ok: false, total: 0, free: 0, used: 0, percent: 0 }; }
  }
  // The marker proves the real dataset is mounted. If the dataset is locked or missing, we stop instead of filling the wrong disk.
  function prepareTarget(): "ok" | "not_writable" {
    try {
      const f = join(dirs.backup, MARKER);
      if (!existsSync(f)) writeFileSync(f, "Skyvault backup target. Keep this file.\n", { flag: "wx" });
      mkdirSync(join(dirs.backup, "drives"), { recursive: true });
      mkdirSync(join(dirs.backup, "versions"), { recursive: true });
      return "ok";
    } catch { return "not_writable"; }
  }
  const targetReady = () => existsSync(join(dirs.backup, MARKER));

  async function testDrive(driveId: string, apiKey?: string): Promise<{ ok: true; folders: string[] } | { ok: false; reason: Reason }> {
    const folders: string[] = [];
    let config: string;
    try { config = configFor(driveId, apiKey || undefined, "test"); } catch { return { ok: false, reason: "key_refused" }; }
    const h = start(bin, argv.folders(config), { line: (l) => { if (folders.length < 200) folders.push(l.replace(/\/$/, "")); } });
    const t = setTimeout(h.stop, 90_000);
    const r = await h.done;
    clearTimeout(t);
    return r.code === 0 ? { ok: true, folders } : { ok: false, reason: r.stopped ? "network" : r.reason };
  }

  function enqueue(drive: number, kind: Kind, attempt = 0, notBefore = 0): number {
    const same = db.one("SELECT id FROM runs WHERE drive=? AND kind=? AND status='queued'", drive, kind);
    if (same) { if (!notBefore) db.run("UPDATE runs SET not_before=0 WHERE id=?", same.id); return same.id; }
    return Number(db.run("INSERT INTO runs(drive,kind,status,queued_at,attempt,not_before) VALUES(?,?,'queued',?,?,?)", drive, kind, now(), attempt, notBefore).lastInsertRowid);
  }
  function finish(id: number, status: string, f: Row = {}) {
    const keys = Object.keys(f);
    db.run(`UPDATE runs SET status=?, ended_at=?${keys.map((k) => `, ${k}=?`).join("")} WHERE id=?`, status, now(), ...keys.map((k) => f[k]), id);
  }
  const countFiles = (dir: string): number => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length : 0;

  // Lists Shade and compares it with the local copy, before anything is downloaded.
  async function surveyDrive(run: Row, drive: Row, config: string, target: string): Promise<Survey | { fail: Reason; stopped: boolean }> {
    const shade = new Map<string, Listed>();
    const handle = start(bin, argv.list(config), { line: (l) => { const f = parseListing(l); if (f) shade.set(f.path, f.at); if (live) live.movedAt = now(); } });
    live = { run: run.id, drive: drive.id, kind: run.kind, stats: null, startedAt: now(), movedAt: now(), handle };
    const r = await handle.done;
    if (r.code !== 0) { live = null; return { fail: r.reason || "other", stopped: r.stopped }; }
    const s = await survey(shade, target, () => { if (live) live.movedAt = now(); });
    await saveIndex(db, drive.id, shade, new Set([...s.fresh, ...s.changed, ...s.moved.map((m) => m.to)]), !drive.size_only, now());
    live = null;
    return s;
  }
  const mustKey = (d: Row) => `must.${d.id}`;
  const holdKey = (d: Row) => `held.${d.id}`;
  function writeList(run: Row, files: string[]): string {
    const f = join(dirs.run, `files-${run.id}.txt`);
    writeFileSync(f, files.filter((x) => !/[\r\n]/.test(x)).join("\n") + "\n", { mode: 0o600 });
    return f;
  }
  async function moveHere(run: Row, drive: Row, config: string, target: string) {
    const s = await surveyDrive(run, drive, config, target);
    if (closing) return;
    if ("fail" in s) { finish(run.id, s.stopped ? "stopped" : "failed", { reason: s.stopped ? "person" : s.fail }); return; }
    let files = 0, size = 0; const done: string[] = [];
    for (const m of s.moved) {
      const from = join(target, m.from), to = join(target, m.to);
      if (existsSync(to) || !existsSync(from)) continue;
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
      utimesSync(to, new Date(m.time), new Date(m.time)); // So the next copy sees it as finished
      files++; size += m.size; done.push(m.to);
    }
    db.set(holdKey(drive), null); alerts.resolve("moved_files", drive.label);
    finish(run.id, "done", { files, bytes: size });
    // Same name and size is a strong hint, not proof. So read some of them in full.
    for (let i = done.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [done[i], done[j]] = [done[j], done[i]]; }
    if (done.length) { db.set(mustKey(drive), { files: done.slice(0, 20), only: true, second: false } satisfies Must); enqueue(drive.id, "deep"); }
    enqueue(drive.id, "copy");
  }

  // Lists the drive first when there's no index yet. False means the run already ended.
  async function needIndex(run: Row, drive: Row, config: string, target: string): Promise<boolean> {
    if (indexed(db, drive.id)) return true;
    const s = await surveyDrive(run, drive, config, target);
    if (closing) return false;
    if (!("fail" in s)) return true;
    finish(run.id, s.stopped ? "stopped" : "failed", { reason: s.stopped ? "person" : s.fail });
    if (!s.stopped) again(run, drive, s.fail);
    return false;
  }
  // Restore a few files for real, then have rclone compare them with Shade, byte for byte.
  async function drill(run: Row, drive: Row, config: string, target: string) {
    if (!(await needIndex(run, drive, config, target))) return;
    const files = pickDrill(db, drive.id, DRILL_BYTES, (p) => existsSync(join(target, p)));
    if (!files.length) return finish(run.id, "done");
    const d = await disk(), need = files.reduce((n, p) => n + sizeOf(db, drive.id, p), 0), to = scratch(dirs.backup), began = now();
    if (d.free - need < d.total * 0.05) { finish(run.id, "failed", { reason: "disk_full" }); return again(run, drive, "disk_full"); }
    const stopper = new AbortController();
    let got: Restored[] = [], took = 0, bad: string[] = [], r: Awaited<Handle["done"]> | null = null, list = "";
    try {
      await clean(dirs.backup);
      live = { run: run.id, drive: drive.id, kind: "drill", stats: null, startedAt: began, movedAt: now(), handle: { done: Promise.resolve(null as never), stop: () => stopper.abort() } };
      try { got = await restore(target, to, files, stopper.signal, () => { if (live) live.movedAt = now(); }); } catch { /* Whatever didn't restore is counted below */ }
      took = now() - began;
      if (closing) return;
      if (stopper.signal.aborted) return finish(run.id, "stopped", { reason: "person" });
      const same = new Set<string>();
      if (got.length) {
        list = writeList(run, got.map((g) => g.path));
        const handle = start(bin, argv.deepCheck({ config, dest: to, list, bwlimit: limits() }), { line: (l) => { if (l.startsWith("= ")) same.add(l.slice(2)); if (live) live.movedAt = now(); }, stats: (s) => { if (live) { live.stats = s; live.movedAt = now(); } } });
        live = { ...live, handle };
        r = await handle.done;
        if (closing) return;
        if (r.stopped) return finish(run.id, "stopped", { reason: "person" });
        // Shade couldn't be reached, so there's no answer yet. That isn't a failed drill.
        if (r.code !== 0 && r.reason !== "other") { finish(run.id, "failed", { reason: r.reason }); return again(run, drive, r.reason); }
      }
      bad = files.filter((p) => !same.has(p));
      markRead(db, drive.id, [...same], now());
    } finally {
      live = null;
      if (list) unlinkSync(list);
      await clean(dirs.backup).catch(() => {});
    }
    const size = got.reduce((n, g) => n + g.size, 0);
    db.bulk("INSERT INTO run_files(run,path,problem) VALUES(?,?,?)", bad.map((p) => [run.id, p, "different"]));
    finish(run.id, bad.length ? "problems" : "done", { files: got.length, bytes: size, matched: files.length - bad.length, differ: bad.length });
    // Somebody may have changed the file in Shade since last night. Copy once more and try again before calling it a failure.
    if (bad.length && run.attempt === 0) { enqueue(drive.id, "copy"); enqueue(drive.id, "drill", 1); return; }
    db.run("INSERT INTO drills(run,drive,batch,at,ok,bytes,ms,detail) VALUES(?,?,?,?,?,?,?,?)", run.id, drive.id, db.get("drillBatch", 0), now(), bad.length ? 0 : 1, size, Math.max(1, took), JSON.stringify(files.map((p) => ({ path: p, ok: !bad.includes(p), size: got.find((g) => g.path === p)?.size ?? 0, sha256: got.find((g) => g.path === p)?.sha256 ?? "" }))));
    if (bad.length) alerts.raise("drill_failed", drive.label); else alerts.resolve("drill_failed", drive.label);
  }
  function startDrill(): number {
    const ready = db.all("SELECT * FROM drives WHERE enabled=1 ORDER BY id").filter((d) => db.one("SELECT 1 FROM runs WHERE drive=? AND kind='copy' AND status='done'", d.id));
    if (!ready.length || db.one("SELECT 1 FROM runs WHERE kind='drill' AND status IN ('queued','running')")) return 0;
    db.set("drillBatch", now()); db.set("drillMailed", false);
    for (const d of ready) enqueue(d.id, "drill");
    return ready.length;
  }

  async function execute(run: Row) {
    const drive = db.one("SELECT * FROM drives WHERE id=?", run.drive)!;
    const plan = getPlan(db);
    db.run("UPDATE runs SET status='running', started_at=? WHERE id=?", now(), run.id);
    const stopWith = (reason: string) => { finish(run.id, "failed", { reason }); again(run, drive, reason); };

    if (!targetReady()) { alerts.raise("target_missing", ""); return stopWith("target_missing"); }
    alerts.resolve("target_missing", "");
    if ((run.kind === "copy" || run.kind === "trial") && (await disk()).percent >= plan.diskStopPercent) { alerts.raise("disk_critical", ""); return stopWith("disk_full"); }

    let config: string;
    try { config = configFor(drive.drive_id); } catch { return stopWith("key_refused"); }
    const target = dest(drive);
    mkdirSync(target, { recursive: true });
    if (run.kind === "move") return moveHere(run, drive, config, target);
    if (run.kind === "drill") return drill(run, drive, config, target);
    if (run.kind === "deep" && !(await needIndex(run, drive, config, target))) return;
    let only: string[] | null = null;
    if (run.kind === "copy" && db.one("SELECT 1 FROM runs WHERE drive=? AND kind='copy' AND status='done'", drive.id)) {
      const s = await surveyDrive(run, drive, config, target);
      if (closing) return;
      if ("fail" in s) {
        if (s.stopped) { const why = db.one("SELECT reason FROM runs WHERE id=?", run.id)!.reason; finish(run.id, "stopped"); if (why && why !== "person") again(run, drive, why); return; }
        return stopWith(s.fail);
      }
      const before = db.get(`gone.${drive.id}`, 0);
      if (s.gone - before >= plan.replacedAlert) alerts.raise("mass_gone", drive.label);
      db.set(`gone.${drive.id}`, s.gone);
      if (s.movedBytes >= plan.movedHoldGB * 1e9 && !db.get(`moveOk.${drive.id}`, false)) {
        // Hold the moved files, and still back up everything else.
        db.set(holdKey(drive), { files: s.moved.length, bytes: s.movedBytes, from: dirname(s.moved[0].from), to: dirname(s.moved[0].to), at: now() } satisfies Held);
        alerts.raise("moved_files", drive.label);
        only = [...s.fresh, ...s.changed];
        if (!only.length) { finish(run.id, "done"); return; }
      } else { db.set(holdKey(drive), null); alerts.resolve("moved_files", drive.label); }
    }
    const counts = { matched: 0, missing: 0, differ: 0, gone: 0, unread: 0 };
    const same: string[] = [], wrong: string[] = [];
    const versions = join(dirs.backup, "versions", drive.slug, new Date(now()).toISOString().slice(0, 19).replaceAll(":", "-") + `-run${run.id}`);
    let list = "";

    const onLine = (l: string) => {
      const mark = l[0], path = l.slice(2);
      if (l[1] !== " " || !path) return;
      if (mark === "=") { counts.matched++; if (run.kind === "deep") same.push(path); }
      else if (mark === "+") { counts.missing++; note(path, "missing"); }
      else if (mark === "*") { counts.differ++; note(path, "different"); }
      else if (mark === "-") counts.gone++;
      else if (mark === "!") { counts.unread++; note(path, "unreadable"); }
    };
    let noted = 0;
    const note = (path: string, problem: string) => { if (run.kind === "deep") wrong.push(path); if (noted++ < 100) db.run("INSERT INTO run_files(run,path,problem) VALUES(?,?,?)", run.id, path, problem); };

    const must = run.kind === "deep" ? db.get<Must | null>(mustKey(drive), null) : null;
    // A private way to change the speed while the copy runs. New name and password every time, on memory-backed storage.
    const remote: Remote | null = run.kind === "copy" ? { socket: join(dirs.run, `rc-${run.id}-${randomBytes(4).toString("hex")}.sock`), user: "skyvault", pass: randomBytes(24).toString("base64url") } : null;
    let args: string[];
    if (run.kind === "trial") {
      const folder = db.get<string>(`trial.${drive.id}`, "");
      args = argv.copy({ config, folder, dest: folder ? join(target, folder) : target, versions, transfers: plan.transfers, bwlimit: "", sizeOnly: false });
    } else if (run.kind === "copy") {
      if (only) list = writeList(run, only);
      args = argv.copy({ config, list: list || undefined, dest: target, versions, transfers: plan.transfers, bwlimit: limits(), socket: remote?.socket, sizeOnly: !!drive.size_only });
    }
    else if (run.kind === "check") args = argv.check({ config, dest: target });
    else {
      const have = (p: string) => existsSync(join(target, p));
      const files = [...new Set([...(must?.files ?? []), ...(must?.only ? [] : pickDeep(db, drive.id, plan.deepGB * 1e9, have))])];
      if (!files.length) return finish(run.id, "done");
      list = writeList(run, files);
      args = argv.deepCheck({ config, dest: target, list, bwlimit: limits() });
    }
    const copying = run.kind === "copy" || run.kind === "trial";
    const watchOut = {
      line: copying ? undefined : onLine,
      stats: (s: Stats) => {
        if (!live) return;
        if (s.bytes !== live.stats?.bytes || s.checks !== live.stats?.checks) live.movedAt = now();
        live.stats = s;
      },
    };
    const handle = start(bin, args, watchOut, remote ?? undefined);
    live = { run: run.id, drive: drive.id, kind: run.kind, stats: null, startedAt: now(), movedAt: now(), handle };
    if (remote) speed.attach(remote);
    let r = await handle.done;
    speed.detach();
    // If this rclone can't open the speed control, a backup still matters more. Go again without it.
    if (remote && r.code !== 0 && !r.stopped && r.reason === "other" && !r.stats && !closing) {
      const i = args.indexOf("--rc");
      live.handle = start(bin, [...args.slice(0, i), ...args.slice(i + 3)], watchOut);
      r = await live.handle.done;
    }
    // The trial copies the same folder twice. If Shade's file dates aren't steady, the second pass would copy everything again,
    // so this drive then compares by size instead of by size and date.
    if (run.kind === "trial" && r.code === 0 && (r.stats?.transfers ?? 0) > 0 && !closing) {
      live.handle = start(bin, args);
      const second = await live.handle.done;
      if (second.code === 0 && (second.stats?.transfers ?? 0) > 0) db.run("UPDATE drives SET size_only=1 WHERE id=?", drive.id);
    }
    live = null;
    if (list) unlinkSync(list);
    if (closing) return; // The next start picks this run up again.
    if (copying) for (const p of r.problems) note(p.path, p.problem);
    const done = { bytes: r.stats?.bytes ?? 0, files: r.stats?.transfers ?? 0, errors: Math.max(r.stats?.errors ?? 0, r.problems.length) };
    if (r.stopped) {
      const reason = db.one("SELECT reason FROM runs WHERE id=?", run.id)!.reason;
      finish(run.id, "stopped", copying ? { ...done, replaced: countFiles(versions) } : {});
      if (reason === "retune") enqueue(drive.id, "copy", run.attempt); // Same job, new number of files at once
      else if (reason && reason !== "person") again(run, drive, reason);
      if (reason === "person") speed.choose({ mode: "auto" });
      return;
    }

    if (run.kind === "trial") return finish(run.id, r.code === 0 ? "done" : "failed", { ...done, reason: r.reason });
    if (run.kind === "copy") {
      const replaced = countFiles(versions);
      if (replaced >= plan.replacedAlert) alerts.raise("mass_change", drive.label);
      if (r.code !== 0) { finish(run.id, "failed", { ...done, replaced, reason: r.reason }); return again(run, drive, r.reason); }
      finish(run.id, "done", { ...done, replaced, reason: "" });
      db.set(`moveOk.${drive.id}`, false);
      if (!db.one("SELECT 1 FROM runs WHERE kind='copy' AND status='queued'")) speed.choose({ mode: "auto" }); // A speed picked by hand lasts for this copy
      markHere(db, drive.id, only);
      for (const c of ["copy_failed", "key_refused", "overdue", "stalled"]) alerts.resolve(c, drive.label);
      alerts.goodNews(drive.label);
      const first = !db.one("SELECT 1 FROM runs WHERE drive=? AND kind='check' AND status IN ('done','problems')", drive.id);
      if (run.attempt >= 100 || first) enqueue(drive.id, "check", run.attempt >= 100 ? 1 : 0);
      return;
    }
    const c = { matched: counts.matched, missing: counts.missing, differ: counts.differ, gone: counts.gone, errors: counts.unread };
    // Files on hold by the Rename Guard are missing on purpose. They already have their own alert.
    const onHold = run.kind === "check" ? Math.min(counts.missing, db.get<Held | null>(holdKey(drive), null)?.files ?? 0) : 0;
    const bad = counts.missing - onHold + counts.differ + counts.unread;
    // rclone ends with an error when anything differs, even when the only difference is a file we kept that Shade no longer has.
    // So the counts decide, unless there are none or rclone named a real cause such as the network.
    if (r.code !== 0 && bad === 0 && (counts.gone + onHold === 0 || r.reason !== "other")) { finish(run.id, "failed", { ...c, reason: r.reason }); return again(run, drive, r.reason); }
    finish(run.id, bad ? "problems" : "done", { ...c, reason: "", ...(run.kind === "deep" ? { files: same.length, bytes: same.reduce((n, p) => n + sizeOf(db, drive.id, p), 0) } : {}) });
    if (run.kind === "check") {
      if (!bad) { alerts.resolve("check_problems", drive.label); alerts.resolve("check_failed", drive.label); }
      // Files added while we were copying show up as missing. Copy once more and check again before worrying anybody.
      else if (run.attempt === 0) enqueue(drive.id, "copy", 100);
      else alerts.raise("check_problems", drive.label);
      if (counts.matched) enqueue(drive.id, "deep");
      return;
    }
    markRead(db, drive.id, same, now());
    if (!bad) { db.set(mustKey(drive), null); alerts.resolve("content_mismatch", drive.label); }
    else if (!must?.second) {
      // Somebody may have changed the file in Shade while we read. Copy once more and read it again before worrying anybody.
      db.set(mustKey(drive), { files: wrong.slice(0, 1000), only: true, second: true } satisfies Must);
      enqueue(drive.id, "copy"); enqueue(drive.id, "deep");
    } else {
      // These stay at the front of the line every week until they match, so the alert can't clear by itself.
      db.set(mustKey(drive), { files: wrong.slice(0, 1000), only: false, second: true } satisfies Must);
      alerts.raise("content_mismatch", drive.label);
    }
  }

  function again(run: Row, drive: Row, reason: string) {
    if (reason === "key_refused") alerts.raise("key_refused", drive.label);
    const tries = run.attempt % 100;
    if (tries < RETRY_MS.length) enqueue(drive.id, run.kind, run.attempt + 1, now() + RETRY_MS[tries]);
    else alerts.raise(run.kind === "copy" ? "copy_failed" : run.kind === "drill" ? "drill_failed" : "check_failed", drive.label);
  }

  function stop(reason = "person") {
    if (!live) return false;
    db.run("UPDATE runs SET reason=? WHERE id=?", reason, live.run);
    live.handle.stop();
    return true;
  }

  // Called every few seconds: watch the disk, spot a stall, start what's due.
  async function tick() {
    if (ticking || closing) return;
    ticking = true;
    try { await look(); } finally { ticking = false; }
  }
  async function look() {
    const plan = getPlan(db);
    const d = await disk();
    if (db.get("ready", false)) {
      if (!d.ok) alerts.raise("target_missing", "");
      if (d.percent >= 90) alerts.raise("disk_critical", ""); else if (d.ok) alerts.resolve("disk_critical", "");
      if (d.percent >= 80 && d.percent < 90) alerts.raise("disk_warning", ""); else if (d.ok) alerts.resolve("disk_warning", "");
    }
    if (live) {
      if (live.kind === "copy") { if (now() - refreshed > 60_000) { refreshed = now(); speed.refresh(); } void speed.step((live.stats?.transfers ?? 0) < (live.stats?.totalTransfers ?? 0)); }
      const label = db.one("SELECT label FROM drives WHERE id=?", live.drive)!.label;
      if (live.kind === "copy" && d.ok && d.percent >= plan.diskStopPercent) stop("disk_full");
      else if (now() - live.movedAt > 2 * HOUR) stop("stalled");
      if (now() - live.movedAt > HOUR / 2) alerts.raise("stalled", label); else alerts.resolve("stalled", label);
      return;
    }
    if (busy) return;
    if (!db.get("ready", false)) {
      const trial = db.one("SELECT * FROM runs WHERE status='queued' AND kind='trial' ORDER BY id LIMIT 1");
      return trial ? launch(trial) : undefined;
    }

    const due = db.get<number>("nextCopy", 0);
    const drives = db.all("SELECT * FROM drives WHERE enabled=1 ORDER BY id");
    if (due && now() >= due) {
      for (const x of drives) {
        enqueue(x.id, "copy");
        if (new Date(now()).getDay() === plan.checkDay) enqueue(x.id, "check");
      }
      db.set("nextCopy", nextAt(plan.startAt, now()));
    }
    const dr = getDrill(db), drillAt = db.get<number>("nextDrill", 0);
    if (dr.on && !drillAt) db.set("nextDrill", nextMonthly(dr.day, plan.startAt, now()));
    else if (dr.on && now() >= drillAt) { startDrill(); db.set("nextDrill", nextMonthly(dr.day, plan.startAt, now())); }
    for (const x of drives) {
      const last = db.one("SELECT MAX(ended_at) t FROM runs WHERE drive=? AND kind='copy' AND status='done'", x.id)!.t ?? x.created_at;
      if (now() - last > 50 * HOUR) alerts.raise("overdue", x.label); else alerts.resolve("overdue", x.label);
    }
    if (db.get("paused", false)) return;
    const next = db.one("SELECT r.* FROM runs r JOIN drives d ON d.id=r.drive WHERE r.status='queued' AND r.not_before<=? AND d.enabled=1 ORDER BY CASE r.kind WHEN 'trial' THEN 0 WHEN 'move' THEN 1 WHEN 'copy' THEN 2 ELSE 3 END, r.id LIMIT 1", now());
    if (next) launch(next);
  }
  function launch(run: Row) {
    busy = true;
    void execute(run).catch(() => finish(run.id, "failed", { reason: "other" })).finally(() => { live = null; busy = false; });
  }

  function boot() {
    // A restart in the middle of a copy isn't a failure. Pick it up again; finished files are skipped.
    for (const r of db.all("SELECT * FROM runs WHERE status='running'")) {
      db.run("UPDATE runs SET status='interrupted', ended_at=? WHERE id=?", now(), r.id);
      enqueue(r.drive, r.kind, r.attempt);
    }
    timer = setInterval(() => void tick().catch(() => {}), 3000);
  }
  return {
    held: (id: number) => db.get<Held | null>(`held.${id}`, null),
    // "move" puts the local files in their new folder. "download" fetches them again and keeps both.
    settleMove(id: number, how: "move" | "download") { if (how === "download") db.set(`moveOk.${id}`, true); return enqueue(id, how === "move" ? "move" : "copy"); },
    speed, startDrill, boot, tick, enqueue, stop, disk, prepareTarget, targetReady, testDrive,
    live: () => (live ? { run: live.run, drive: live.drive, kind: live.kind, stats: live.stats, startedAt: live.startedAt } : null),
    idle: () => !busy,
    schedule: () => db.set("nextCopy", nextAt(getPlan(db).startAt, now())),
    close: () => { closing = true; clearInterval(timer); live?.handle.stop(); },
  };
}
