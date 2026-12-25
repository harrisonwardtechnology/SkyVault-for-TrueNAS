import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVerifier } from "../src/access";
import { openDb, type Db } from "../src/db";
import { createVault, loadMasterKey, seal, unseal, type Vault } from "../src/seal";
import { CATALOG, createAlerts, type Alerts } from "../src/alerts";
import { createEngine, type Engine } from "../src/engine";
import { createAuth, type Auth } from "../src/auth";
import { createFiles } from "../src/files";
import { createMfa, totpAt, type Mfa } from "../src/mfa";
import { clean, scratch } from "../src/drill";
import { coldCsv, coldFolders, coldTotals, coverage, monthsAgo, pickDeep, saveIndex } from "../src/index";
import { buildDrill, buildReport, drillDue, fullOn, reportDue } from "../src/report";
import { ask, target } from "../src/speed";
import { snapshotTime, watchSnapshots } from "../src/snapshots";
import { keyDaysLeft, watchKey } from "../src/watch";
import { createApp } from "../src/http";
import { argv, classify, start } from "../src/rclone";
import { bwlimit, DEFAULT_NOTIFY, DEFAULT_PLAN, nextAt, nextMonthly, nextOn } from "../src/settings";

const FAKE = join(__dirname, "fake-rclone.mjs"), DRIVE = "11111111-2222-3333-4444-555555555555";
let dir: string, db: Db, vault: Vault, alerts: Alerts, engine: Engine, sent: { url: string; init: any }[], clock: number;
const shade = (f: string, body: string) => { const p = join(dir, "shade", DRIVE, f); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, body); };
const backup = (f: string) => join(dir, "backup", "drives", "main", f);
const mode = (m: string) => writeFileSync(join(dir, "shade", "mode"), m);
const runs = () => db.all("SELECT kind,status,attempt,reason FROM runs ORDER BY id");
const openAlerts = () => db.all("SELECT code FROM alerts WHERE resolved_at IS NULL").map((a) => a.code);
async function settle(max = 40) { for (let i = 0; i < max; i++) { await engine.tick(); while (!engine.idle()) await new Promise((r) => setTimeout(r, 10)); if (!db.one("SELECT 1 FROM runs WHERE status='queued' AND not_before<=?", clock)) return; } }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sky-nas-"));
  for (const d of ["shade", "backup", "run"]) mkdirSync(join(dir, d));
  vi.stubEnv("APP_ENV", "test"); vi.stubEnv("FAKE_SHADE", join(dir, "shade"));
  clock = new Date(2026, 11, 22, 12, 0).getTime();
  db = openDb(join(dir, "data", "s.db")); vault = createVault(db, loadMasterKey(join(dir, "data", "master.key")));
  sent = [];
  alerts = createAlerts(db, vault, (async (url: any, init: any) => { sent.push({ url: String(url), init }); return new Response(JSON.stringify({ data: { succeeded: 1, failed: 0 } })); }) as any, () => clock);
  engine = createEngine(db, vault, alerts, FAKE, { backup: join(dir, "backup"), run: join(dir, "run") }, () => clock, { settle: 60, measure: 150 });
  vault.set("shade_key", "good-key-123");
  db.run("INSERT INTO drives(id,label,slug,drive_id,created_at) VALUES(1,'Client Secret Show','main',?,?)", DRIVE, clock);
  shade("October/clip one.mov", "aaaa"); shade("October/clip two.mov", "bbbbbb"); shade("July/x.mov", "cc");
  engine.prepareTarget(); db.set("ready", true); db.set("nextCopy", nextAt("19:30", clock));
});
afterEach(() => { engine.close(); db.close(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe("rclone runner: Shade is only ever read", () => {
  const src = readFileSync(join(__dirname, "../src/rclone.ts"), "utf8");
  const all = readdirSync(join(__dirname, "../src")).map((f) => ({ f, t: readFileSync(join(__dirname, "../src", f), "utf8") }));
  it("can only build version, lsf, copy and check, with Shade as the source", () => {
    const o = { config: "/run/c", dest: "/backup/drives/a", versions: "/backup/versions/a", transfers: 8, bwlimit: "", sizeOnly: false };
    const made = [argv.version(), argv.folders("/run/c"), argv.list("/run/c"), argv.copy({ ...o, list: "/run/l" }), argv.copy(o), argv.check(o), argv.deepCheck({ ...o, list: "/run/l", bwlimit: "1M" })];
    expect([...new Set(made.map((m) => m[0]))]).toEqual(["version", "lsf", "copy", "check"]);
    for (const m of made.slice(1)) { expect(m[1]).toMatch(/^shade:/); expect(m.slice(2).some((x) => x.startsWith("shade:"))).toBe(false); }
    for (const w of ["sync", "move", "delete", "deletefile", "purge", "rmdirs", "cleanup", "dedupe", "rcat", "config"]) expect(() => start("/bin/true", [w])).toThrow("command_not_allowed");
    expect(src).not.toMatch(/"(sync|move|moveto|delete|deletefile|purge|rmdir|rmdirs|cleanup|dedupe|rcat|bisync|--delete-[a-z]+)"/);
  });
  it("starts programs in one place, never through a shell", () => {
    expect(all.filter((x) => /child_process/.test(x.t)).map((x) => x.f)).toEqual(["rclone.ts"]);
    expect(src.match(/\bspawn\(/g)!.length).toBe(1);
    expect(src).toContain("shell: false");
  });
  it("removes only its own temporary list file, and renames in one place only", () => {
    const hits = all.filter((x) => /\b(unlinkSync|rmSync|rmdirSync|renameSync|copyFileSync|truncateSync|unlink|rm|rename)\(/.test(x.t)).map((x) => x.f);
    expect(hits).toEqual(["drill.ts", "engine.ts"]);
    // The drill empties its own scratch folder, and every path goes through the check first.
    const d = all.find((x) => x.f === "drill.ts")!.t; expect(d.match(/(unlinkSync|rmdirSync)\([^)]*\)/g)).toEqual(["rmdirSync(p)", "unlinkSync(p)"]); expect(d).toContain("const p = inside(join(dir, e.name));");
    expect(all.find((x) => x.f === "engine.ts")!.t.match(/unlinkSync\([^)]*\)/g)).toEqual(["unlinkSync(list)", "unlinkSync(list)"]);
    expect(all.find((x) => x.f === "engine.ts")!.t.match(/renameSync\(.*/g)).toEqual(["renameSync(from, to);"]);
    expect(all.find((x) => x.f === "engine.ts")!.t).toContain("if (existsSync(to) || !existsSync(from)) continue;");
    expect(all.filter((x) => /DELETE FROM|DROP TABLE/.test(x.t))).toEqual([]);
  });
  it("treats folder names as data and refuses bad paths, limits and overlaps", () => {
    const o = { config: "/run/c", dest: "/b/d", versions: "/b/v", transfers: 1, bwlimit: "", sizeOnly: false };
    expect(argv.copy({ ...o, folder: "--delete-excluded; rm -rf /" })[1]).toBe("shade:--delete-excluded; rm -rf ");
    for (const bad of ["../x", "a/../../b", "a\nb"]) expect(() => argv.copy({ ...o, folder: bad })).toThrow();
    expect(() => argv.copy({ ...o, versions: "/b/d/old" })).toThrow("overlap");
    expect(() => argv.copy({ ...o, bwlimit: "1M --x=$(id)" })).toThrow("bad_limit");
  });
  it("turns rclone's words into fixed reasons", () => {
    expect(classify("write: no space left on device")).toBe("disk_full"); expect(classify("HTTP error 401")).toBe("key_refused"); expect(classify("429 Too Many Requests")).toBe("rate_limited"); expect(classify("dial tcp: no such host")).toBe("network");
  });
});

describe("engine", () => {
  it("copies, checks, then reads files in full", async () => {
    engine.enqueue(1, "copy"); await settle();
    expect(readFileSync(backup("October/clip one.mov"), "utf8")).toBe("aaaa");
    expect(runs().map((r) => `${r.kind} ${r.status}`)).toEqual(["copy done", "check done", "deep done"]);
    expect(db.one("SELECT matched FROM runs WHERE kind='check'")!.matched).toBe(3);
    expect(openAlerts()).toEqual([]);
  });
  it("keeps the old version when a file changes, and keeps files deleted in Shade", async () => {
    engine.enqueue(1, "copy"); await settle();
    shade("October/clip one.mov", "changed!"); rmSync(join(dir, "shade", DRIVE, "July/x.mov")); clock += 60_000;
    engine.enqueue(1, "copy"); engine.enqueue(1, "check"); await settle();
    expect(readFileSync(backup("October/clip one.mov"), "utf8")).toBe("changed!"); expect(existsSync(backup("July/x.mov"))).toBe(true);
    const v = join(dir, "backup/versions/main"), day = readdirSync(v)[0];
    expect(readFileSync(join(v, day, "October/clip one.mov"), "utf8")).toBe("aaaa");
    const c = db.one("SELECT * FROM runs WHERE kind='check' ORDER BY id DESC")!; expect([c.status, c.gone, c.missing]).toEqual(["done", 1, 0]);
  });
  it("copies again before raising a check problem, so a file added mid-copy worries nobody", async () => {
    engine.enqueue(1, "copy"); await settle();
    writeFileSync(backup("October/clip two.mov"), "x"); const s = statSync(join(dir, "shade", DRIVE, "October/clip two.mov"));
    utimesSync(backup("October/clip two.mov"), s.atime, s.mtime);
    engine.enqueue(1, "check"); await settle(); expect(openAlerts()).toEqual([]);
    expect(readFileSync(backup("October/clip two.mov"), "utf8")).toBe("bbbbbb");
  });
  it("catches same-size damage with the deep check", async () => {
    engine.enqueue(1, "copy"); await settle();
    const p = backup("July/x.mov"), s = statSync(p); writeFileSync(p, "ZZ"); utimesSync(p, s.atime, s.mtime);
    engine.enqueue(1, "check"); await settle();
    expect(openAlerts()).toContain("content_mismatch");
  });
  it("retries a network problem, then alerts, then clears itself", async () => {
    mode("network"); engine.enqueue(1, "copy");
    for (const m of [0, 6, 16, 61]) { clock += m * 60_000; await settle(); }
    expect(runs().filter((r) => r.status === "failed").length).toBe(4); expect(openAlerts()).toEqual(["copy_failed"]);
    mode(""); engine.enqueue(1, "copy"); await settle(); expect(openAlerts()).toEqual([]);
  });
  it("stops when the dataset isn't mounted, and writes nothing there", async () => {
    rmSync(join(dir, "backup"), { recursive: true }); mkdirSync(join(dir, "backup"));
    engine.enqueue(1, "copy"); await engine.tick(); while (!engine.idle()) await new Promise((r) => setTimeout(r, 10));
    expect(openAlerts()).toContain("target_missing"); expect(readdirSync(join(dir, "backup"))).toEqual([]);
  });
  it("raises an alert when many files change at once", async () => {
    db.set("plan", { ...DEFAULT_PLAN, replacedAlert: 10 });
    for (let i = 0; i < 12; i++) shade(`many/${i}.mov`, "old"); engine.enqueue(1, "copy"); await settle();
    for (let i = 0; i < 12; i++) shade(`many/${i}.mov`, "encrypted"); engine.enqueue(1, "copy"); await settle();
    expect(openAlerts()).toContain("mass_change");
  });
  it("switches to size compare when the test copy finds unsteady dates", async () => {
    db.set("ready", false); db.set("trial.1", "October"); mode("baddates"); engine.enqueue(1, "trial"); await settle();
    expect(db.one("SELECT size_only FROM drives")!.size_only).toBe(1); expect(existsSync(backup("October/clip one.mov"))).toBe(true); expect(existsSync(backup("July/x.mov"))).toBe(false);
  });
  it("picks an interrupted run up again after a restart, and starts nightly on time", async () => {
    db.run("INSERT INTO runs(drive,kind,status,queued_at) VALUES(1,'copy','running',?)", clock); engine.boot();
    expect(runs().map((r) => r.status)).toEqual(["interrupted", "queued"]); await settle();
    const n = runs().length; clock = nextAt("19:30", clock) + 1000; await settle(); expect(runs().length).toBeGreaterThan(n); expect(db.get("nextCopy", 0)).toBeGreaterThan(clock);
  });
  it("uses 80 percent of the last speed test in the timetable", () => { expect(bwlimit(DEFAULT_PLAN, 200e6)).toContain(`Mon-07:00,${Math.round(160e6 / 1024)}K Mon-19:00,off`); expect(bwlimit({ ...DEFAULT_PLAN, autoSpeed: false }, 200e6)).toContain("Mon-07:00,100M"); });
  it("builds a weekday timetable", () => { expect(bwlimit(DEFAULT_PLAN)).toContain("Mon-07:00,100M Mon-19:00,off"); expect(bwlimit({ ...DEFAULT_PLAN, workLimit: false })).toBe(""); });
});

describe("secrets and alerts", () => {
  it("seals secrets, and a sealed value won't open under another name", () => {
    expect(readFileSync(join(dir, "data", "s.db")).includes("good-key-123")).toBe(false);
    const s = seal(vault.key, "a", "hello"); expect(unseal(vault.key, "a", s)).toBe("hello"); expect(() => unseal(vault.key, "b", s)).toThrow();
    expect(statSync(join(dir, "data", "master.key")).mode & 0o777).toBe(0o600);
  });
  it("sends one email and text per problem with no drive or file name", async () => {
    db.set("notify", { ...DEFAULT_NOTIFY, emailFrom: "skyvault@example.com", emailTo: ["me@example.com"], twilioAccount: "AC" + "0".repeat(32), twilioKeySid: "SK" + "0".repeat(32), smsFrom: "+19725550100", smsTo: ["+19725550101"] });
    vault.set("smtp2go_key", "api-x"); vault.set("twilio_secret", "tw-secret");
    alerts.raise("copy_failed", "Client Secret Show"); alerts.raise("copy_failed", "Client Secret Show"); await new Promise((r) => setTimeout(r, 20));
    expect(sent.map((s) => new URL(s.url).host).sort()).toEqual(["api.smtp2go.com", "api.twilio.com"]);
    expect(JSON.stringify(sent)).not.toContain("Client Secret Show");
    alerts.resolve("copy_failed", "Client Secret Show"); await new Promise((r) => setTimeout(r, 20)); expect(sent.length).toBe(3);
  });
  it("stops at 20 texts a day and tells Uptime Kuma when something is wrong", async () => {
    db.set("notify", { ...DEFAULT_NOTIFY, twilioAccount: "AC" + "0".repeat(32), twilioKeySid: "SK" + "0".repeat(32), smsFrom: "+19725550100", smsTo: ["+19725550101"] }); vault.set("twilio_secret", "x");
    for (let i = 0; i < 25; i++) await alerts.test(); expect(sent.length).toBe(20);
    vault.set("kuma_url", "http://10.0.0.5:3001/api/push/abc"); await alerts.heartbeat(); expect(sent.at(-1)!.url).toContain("status=up");
    alerts.raise("disk_critical", ""); await alerts.heartbeat(); expect(sent.at(-1)!.url).toContain("status=down");
  });
  it("uses no em dashes in alerts", () => { expect(JSON.stringify(CATALOG)).not.toMatch(/\u2014/); });
});

describe("rename guard", () => {
  const big = () => db.set("plan", { ...DEFAULT_PLAN, movedHoldGB: 1e-9 });
  const start0 = async () => { big(); engine.enqueue(1, "copy"); await settle(); renameSync(join(dir, "shade", DRIVE, "October"), join(dir, "shade", DRIVE, "Fall Shows")); mkdirSync(join(dir, "shade", DRIVE, "new")); shade("new/fresh.mov", "brand new"); clock += 60_000; engine.enqueue(1, "copy"); await settle(); };
  const lastCopy = () => JSON.parse(readFileSync(join(dir, "shade", "calls.log"), "utf8").trim().split("\n").filter((l) => l.startsWith('["copy"')).at(-1)!) as string[];
  it("holds a renamed folder, backs up everything else, and says so once", async () => {
    await start0();
    expect(engine.held(1)).toMatchObject({ files: 2, from: "October", to: "Fall Shows" }); expect(openAlerts()).toEqual(["moved_files"]);
    expect(existsSync(backup("new/fresh.mov"))).toBe(true); expect(existsSync(backup("Fall Shows"))).toBe(false); expect(lastCopy()).toContain("--files-from-raw");
    engine.enqueue(1, "check"); await settle(); expect(openAlerts()).toEqual(["moved_files"]);
  });
  it("move: puts the local copy in the new folder, reads it in full, and downloads nothing again", async () => {
    await start0(); engine.settleMove(1, "move"); await settle();
    expect(readFileSync(backup("Fall Shows/clip one.mov"), "utf8")).toBe("aaaa"); expect(existsSync(backup("October/clip one.mov"))).toBe(false);
    expect(openAlerts()).toEqual([]); expect(engine.held(1)).toBeNull();
    expect(db.one("SELECT files FROM runs WHERE kind='copy' ORDER BY id DESC")!.files).toBe(0); expect(db.one("SELECT matched, status FROM runs WHERE kind='deep' ORDER BY id DESC")).toMatchObject({ matched: 2, status: "done" });
  });
  it("download: fetches them again and keeps both copies", async () => {
    await start0(); engine.settleMove(1, "download"); await settle();
    expect(existsSync(backup("Fall Shows/clip one.mov"))).toBe(true); expect(existsSync(backup("October/clip one.mov"))).toBe(true); expect(openAlerts()).toEqual([]);
  });
  it("doesn't guess when two files look the same", async () => {
    big(); shade("a/C0001.mov", "1111"); shade("b/C0001.mov", "2222"); engine.enqueue(1, "copy"); await settle();
    for (const f of ["a", "b"]) renameSync(join(dir, "shade", DRIVE, f), join(dir, "shade", DRIVE, `moved-${f}`)); engine.enqueue(1, "copy"); await settle();
    expect(engine.held(1)).toBeNull(); expect(readFileSync(backup("moved-a/C0001.mov"), "utf8")).toBe("1111");
  });
  it("raises an alert when a lot of files vanish from Shade", async () => {
    db.set("plan", { ...DEFAULT_PLAN, replacedAlert: 10 }); for (let i = 0; i < 12; i++) shade(`many/${i}.mov`, "x" + i); engine.enqueue(1, "copy"); await settle();
    rmSync(join(dir, "shade", DRIVE, "many"), { recursive: true }); engine.enqueue(1, "copy"); await settle(); expect(openAlerts()).toEqual(["mass_gone"]); expect(existsSync(backup("many/3.mov"))).toBe(true);
  });
});

describe("speed", () => {
  const rc = () => (existsSync(join(dir, "shade/rc.log")) ? readFileSync(join(dir, "shade/rc.log"), "utf8").trim().split("\n") : []), nap = (n: number) => new Promise((x) => setTimeout(x, n));
  const until = async (f: () => boolean) => { for (let i = 0; i < 200; i++) { await engine.tick(); if (f()) return; await nap(20); } throw new Error("timed out: " + JSON.stringify([engine.speed.view(), rc()])); };
  const paced = async () => { mode("paced"); engine.enqueue(1, "copy"); await until(() => engine.live()?.stats != null); }, done = async () => { mode(""); await settle(); };
  it("picks the right speed for the time and the choice", () => {
    const day = new Date(2026, 11, 22, 12).getTime(), night = new Date(2026, 11, 22, 21).getTime(), sat = new Date(2026, 11, 26, 12).getTime(), line = { at: 0, bps: 200e6 }, auto = { mode: "auto" as const };
    expect(target(DEFAULT_PLAN, auto, line, day)).toBe(160e6); expect(target(DEFAULT_PLAN, auto, null, day)).toBe(100e6); expect(target(DEFAULT_PLAN, auto, line, night)).toBe(0); expect(target(DEFAULT_PLAN, auto, line, sat)).toBe(0);
    expect(target({ ...DEFAULT_PLAN, autoSpeed: false }, auto, line, day)).toBe(100e6); expect(target(DEFAULT_PLAN, { mode: "slow" }, line, night)).toBe(50e6); expect(target(DEFAULT_PLAN, { mode: "full" }, line, day)).toBe(0); expect(target(DEFAULT_PLAN, { mode: "fixed", MBps: 40 }, line, day)).toBe(40e6);
    expect(target(DEFAULT_PLAN, auto, { at: 0, bps: 2e6 }, day)).toBe(5e6);
  });
  it("tests the line during work hours, settles at 80 percent, and waits 30 minutes before the next test", async () => {
    await paced(); await until(() => !!engine.speed.view().line && !engine.speed.view().testing && !!engine.speed.view().limit);
    const v = engine.speed.view(); expect(v.line!.bps / 250e6).toBeGreaterThan(0.85); expect(v.line!.bps / 250e6).toBeLessThan(1.15); expect(v.limit).toBeCloseTo(v.line!.bps * 0.8, -3); 
    // It may hold the work hours limit until files start moving. The line test must run with no limit, then the new limit goes on.
    const off = rc().indexOf("/core/bwlimit off"); expect(off).toBeGreaterThanOrEqual(0); expect(off).toBeLessThanOrEqual(1); expect(rc().at(-1)).toBe(`/core/bwlimit ${Math.round(v.limit! / 1024)}K`);
    for (let i = 0; i < 5; i++) { await engine.tick(); await nap(10); } expect(v.history.length).toBe(1); clock += 31 * 60_000; await until(() => engine.speed.view().history.length === 2); await done();
  });
  it("changes speed mid-copy without a restart, then goes back to auto when the copy ends", async () => {
    clock = new Date(2026, 11, 22, 21).getTime(); db.set("nextCopy", clock + 1e9); await paced(); await until(() => engine.speed.view().limit === 0); expect(engine.speed.view().history).toEqual([]); // nights: full speed, no testing
    engine.speed.choose({ mode: "fixed", MBps: 40 }); await until(() => engine.speed.view().limit === 40e6); expect(rc().at(-1)).toBe(`/core/bwlimit ${Math.round(40e6 / 1024)}K`); expect(runs().filter((x) => x.kind === "copy").length).toBe(1);
    engine.speed.testNow(); await until(() => engine.speed.view().history.length === 1 && engine.speed.view().limit === 40e6); await done(); expect(engine.speed.view().choice).toEqual({ mode: "auto" }); expect(runs()[0]).toMatchObject({ kind: "copy", status: "done" });
  });
  it("a new number of files at once restarts the same copy, with no wait and no alert", async () => {
    await paced(); db.set("plan", { ...DEFAULT_PLAN, transfers: 16 }); engine.stop("retune"); while (!engine.idle()) await nap(10); expect(runs().map((x) => x.status)).toEqual(["stopped", "queued"]); await done();
    const copies = readFileSync(join(dir, "shade/calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l[0] === "copy"); expect(copies[1][copies[1].indexOf("--transfers") + 1]).toBe("16"); expect(openAlerts()).toEqual([]);
  });
  it("still backs up when rclone can't open the speed control", async () => { mode("norc"); engine.enqueue(1, "copy"); await settle(); expect(existsSync(backup("July/x.mov"))).toBe(true); expect(runs()[0].status).toBe("done"); });
  it("can only read counters and set the speed, and the password never shows in the command", async () => {
    const src = readFileSync(join(__dirname, "../src/speed.ts"), "utf8"); expect(src).toContain('const CALLS = ["core/stats", "core/bwlimit"] as const;'); expect(src).not.toMatch(/operations\/|sync\/|config\/|core\/command|job\//);
    expect(() => ask({ socket: "/x", user: "", pass: "" }, "operations/purge" as any)).toThrow("call_not_allowed");
    await paced(); await done(); const line = readFileSync(join(dir, "shade/calls.log"), "utf8"); expect(line).toContain("unix://"); expect(line).not.toMatch(/rc-pass|rc-no-auth|0\.0\.0\.0|:5572/);
  });
});

describe("bigger deep checks", () => {
  const read = () => db.all("SELECT path FROM files WHERE checked_at>0 ORDER BY path").map((x) => x.path);
  it("takes turns, so every file gets read, then starts over with the oldest", async () => {
    engine.enqueue(1, "copy"); await settle(); expect(coverage(db, 1)).toMatchObject({ files: 3, readFiles: 3 }); // small library, all in one go
    db.run("UPDATE files SET checked_at=0"); db.set("plan", { ...DEFAULT_PLAN, deepGB: 4e-9 }); // four bytes a week
    const order: number[] = [];
    for (let w = 0; w < 4 && read().length < 3; w++) { clock += 7 * 86_400_000; engine.enqueue(1, "deep"); await settle(); order.push(read().length); }
    expect(read().length).toBe(3); expect(order[0]).toBeLessThan(3);
    const at = (p: string) => db.one("SELECT checked_at t FROM files WHERE path=?", p)!.t; expect(at(pickDeep(db, 1, 1, () => true)[0])).toBe(db.one("SELECT MIN(checked_at) t FROM files")!.t);
  });
  it("a changed file has to be read again, an unchanged one doesn't", async () => {
    engine.enqueue(1, "copy"); await settle(); shade("July/x.mov", "longer now"); clock += 60_000; engine.enqueue(1, "copy"); await settle();
    expect(read()).toEqual(["October/clip one.mov", "October/clip two.mov"]);
  });
  it("a file changed in Shade mid-week is copied and read again, with no alarm", async () => {
    engine.enqueue(1, "copy"); await settle(); shade("July/x.mov", "NN"); utimesSync(join(dir, "shade", DRIVE, "July/x.mov"), 1e9, 1e9);
    engine.enqueue(1, "deep"); await settle(); expect(openAlerts()).toEqual([]); expect(readFileSync(backup("July/x.mov"), "utf8")).toBe("NN");
  });
  it("damage stays at the front of the line, and the alert can't clear until it's fixed", async () => {
    engine.enqueue(1, "copy"); await settle(); const p = backup("July/x.mov"), t = statSync(p); writeFileSync(p, "ZZ"); utimesSync(p, t.atime, t.mtime);
    engine.enqueue(1, "deep"); await settle(); expect(openAlerts()).toEqual(["content_mismatch"]);
    db.set("plan", { ...DEFAULT_PLAN, deepGB: 1e-9 }); engine.enqueue(1, "deep"); await settle(); expect(openAlerts()).toEqual(["content_mismatch"]);
    writeFileSync(p, "cc"); utimesSync(p, t.atime, t.mtime); engine.enqueue(1, "deep"); await settle(); expect(openAlerts()).toEqual([]);
  });
});

describe("restore drill", () => {
  const drills = () => db.all("SELECT * FROM drills ORDER BY id"), left = () => (existsSync(scratch(join(dir, "backup"))) ? readdirSync(scratch(join(dir, "backup"))) : []);
  it("restores files for real, proves they match, cleans up, and emails the proof with no names", async () => {
    db.set("notify", { ...DEFAULT_NOTIFY, emailFrom: "skyvault@example.com", emailTo: ["me@example.com"] }); vault.set("smtp2go_key", "k");
    engine.enqueue(1, "copy"); await settle(); expect(engine.startDrill()).toBe(1); expect(engine.startDrill()).toBe(0); expect(await drillDue(db, alerts, clock)).toBeNull(); await settle();
    const d = drills()[0], f = JSON.parse(d.detail); expect([d.ok, f.length]).toEqual([1, 3]); expect(f.find((x: any) => x.path === "July/x.mov").sha256).toBe(createHash("sha256").update("cc").digest("hex")); expect(left()).toEqual([]);
    expect(await drillDue(db, alerts, clock)).toBe(true); expect(await drillDue(db, alerts, clock)).toBeNull();
    const m = JSON.parse(sent.at(-1)!.init.body); expect(m.subject).toBe("Skyvault: Restore Drill Passed"); expect(m.text_body).toContain("Matched Shade Byte for Byte: 3 of 3"); expect(JSON.stringify(m)).not.toMatch(/\.mov|October|Client Secret Show|\u2014/);
  });
  it("catches a damaged backup, tries once more, then says so", async () => {
    engine.enqueue(1, "copy"); await settle(); const p = backup("July/x.mov"), t = statSync(p); writeFileSync(p, "ZZ"); utimesSync(p, t.atime, t.mtime);
    engine.startDrill(); await settle(); expect(drills().map((d) => d.ok)).toEqual([0]); expect(openAlerts()).toEqual(["drill_failed"]); expect(left()).toEqual([]);
    expect(buildDrill(db, drills()[0].batch).subject).toContain("Didn't Pass"); expect(db.all("SELECT status FROM runs WHERE kind='drill'").length).toBe(2);
  });
  it("runs by itself once a month", async () => {
    engine.enqueue(1, "copy"); await settle(); const at = db.get("nextDrill", 0); expect(at).toBe(nextMonthly(1, "19:30", clock)); expect(new Date(at).getDate()).toBe(1);
    clock = at + 1000; await settle(); expect(drills().length).toBe(1); expect(db.get("nextDrill", 0)).toBeGreaterThan(clock);
    db.set("drill", { on: false, day: 1 }); clock = db.get("nextDrill", 0) + 1000; await settle(); expect(drills().length).toBe(1);
  });
  it("cleaning never leaves the scratch folder, even through a link", async () => {
    const root = scratch(join(dir, "backup")); mkdirSync(join(root, "a/b"), { recursive: true }); writeFileSync(join(root, "a/b/c"), "x"); mkdirSync(join(dir, "backup/drives/main"), { recursive: true }); writeFileSync(backup("keep.mov"), "keep"); symlinkSync(join(dir, "backup/drives"), join(root, "link"));
    await clean(join(dir, "backup")); expect(left()).toEqual([]); expect(readFileSync(backup("keep.mov"), "utf8")).toBe("keep");
  });
});

describe("cold footage", () => {
  const add = (rows: [string, number, number, boolean?][]) => saveIndex(db, 1, new Map(rows.map(([p, gb, m]) => [p, { size: gb * 1e9, time: monthsAgo(m, clock) - 1000 }])), new Set(rows.filter((x) => x[3]).map((x) => x[0])), true, clock);
  it("adds up what hasn't changed, by age and folder", async () => {
    await add([["2023/Show A/a.mov", 100, 30], ["2023/Show B/b.mov", 50, 13, true], ["2026/new.mov", 40, 0], ["2026/mid.mov", 10, 7], ["loose.mov", 5, 25]]);
    const t = coldTotals(db, clock); expect(t.bytes).toBe(205e9); expect(t.ages.map((a) => a.bytes / 1e9)).toEqual([165, 155, 105]);
    const f = coldFolders(db, 12, clock); expect(f.map((x) => [x.name, x.coldBytes / 1e9, x.hereBytes / 1e9])).toEqual([["2023", 150, 100], ["Files Not in a Folder", 5, 5]]); expect(f[0].more).toBe(true);
    expect(coldFolders(db, 12, clock, 1, "2023").map((x) => [x.name, x.path, x.more])).toEqual([["Show A", "2023/Show A", false], ["Show B", "2023/Show B", false]]);
    await add([["2023/Show A/a.mov", 100, 30]]); expect(coldTotals(db, clock).bytes).toBe(100e9); // files gone from Shade stop counting
  });
  it("handles odd names, and a spreadsheet can't be tricked into running one", async () => {
    await add([["=HYPERLINK(1)/a.mov", 1, 30], ["100% \"real\"_x/ñ/a.mov", 2, 30], ["100% \"real\"_xy/a.mov", 2, 30]]);
    expect(coldFolders(db, 24, clock, 1, '100% "real"_x').map((x) => x.name)).toEqual(["ñ"]);
    const c = coldCsv(coldFolders(db, 24, clock), 24); expect(c).toContain('"\'=HYPERLINK(1)"'); expect(c).toContain('"100% ""real""_x"');
  });
  it("counts months by the calendar", () => { expect(new Date(monthsAgo(6, new Date(2026, 7, 31).getTime())).getMonth()).toBe(1); });
});

it("the version matches everywhere", () => {
  const v = /VERSION = "([\d.]+)"/.exec(readFileSync(join(__dirname, "../src/http.ts"), "utf8"))![1];
  for (const f of ["Dockerfile", "package.json", "truenas-app.yaml", "truenas-app-with-tunnel.yaml", "README.md"]) expect(readFileSync(join(__dirname, "..", f), "utf8"), f).toContain(v);
});

describe("snapshots, key end date, tickets and the weekly report", () => {
  const snap = (...names: string[]) => { for (const n of names) mkdirSync(join(dir, "backup/.zfs/snapshot", n), { recursive: true }); };
  const on = (d: number) => `auto-2026-12-${String(d).padStart(2, "0")}_00-00`, watch = () => watchSnapshots(db, alerts, join(dir, "backup"), clock);
  it("watches snapshots: grace, late, back, and disappearing", async () => {
    expect((await watch()).state).toBe("unseen"); expect(openAlerts()).toEqual([]);
    clock += 40 * 3_600_000; await watch(); expect(openAlerts()).toEqual(["snapshots_unseen"]);
    snap(on(19), on(20), on(21), on(22), on(23)); clock = new Date(2026, 11, 23, 12).getTime(); expect((await watch()).state).toBe("ok"); expect(openAlerts()).toEqual([]);
    clock = new Date(2026, 11, 25, 12).getTime(); await watch(); expect(openAlerts()).toEqual(["snapshots_late"]);
    rmSync(join(dir, "backup/.zfs"), { recursive: true }); snap(on(25)); await watch(); expect(openAlerts()).toEqual(["snapshots_dropped"]);
    expect(snapshotTime("manual")).toBeNull();
  });
  it("warns 30, 7 and 1 days before the key ends, with no false all clear", async () => {
    db.set("notify", { ...DEFAULT_NOTIFY, emailFrom: "skyvault@example.com", emailTo: ["me@example.com"] }); vault.set("smtp2go_key", "k"); db.set("keyExpires", "2027-01-31");
    const at = async (y: number, m: number, d: number) => { watchKey(db, alerts, new Date(y, m, d, 9).getTime()); await new Promise((r) => setTimeout(r, 5)); return openAlerts(); };
    expect(await at(2026, 11, 22)).toEqual([]); expect(await at(2027, 0, 5)).toEqual(["key_30"]); expect(await at(2027, 0, 25)).toEqual(["key_7"]); expect(await at(2027, 0, 31)).toEqual(["key_1"]);
    expect(JSON.stringify(sent)).not.toContain("All Clear"); db.set("keyExpires", "2027-06-30"); expect(await at(2027, 0, 31)).toEqual([]); expect(JSON.stringify(sent)).toContain("All Clear");
    expect(keyDaysLeft("", 0)).toBeNull();
  });
  it("opens and closes one Relay ticket per critical alert, retries, and keeps Kuma from doubling it", async () => {
    db.set("notify", { ...DEFAULT_NOTIFY, relayUrl: "https://relay.example.com", relayClient: "Example Co" }); vault.set("relay_secret", "s".repeat(40)); vault.set("kuma_url", "https://kuma.example/api/push/x");
    let up = false; const got: any[] = [], kuma: string[] = [];
    const a = createAlerts(db, vault, (async (url: any, init: any) => { if (String(url).includes("kuma.example")) { kuma.push(String(url)); return new Response("{}"); } if (!up) throw new Error("down"); got.push({ url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) }); return new Response('{"ok":true}'); }) as any, () => clock);
    a.raise("copy_failed", "Client Secret Show"); a.raise("disk_warning", ""); await new Promise((r) => setTimeout(r, 10)); await a.heartbeat(); expect(kuma.at(-1)).toContain("status=down");
    up = true; await a.tickets(); await a.tickets(); expect(got.length).toBe(1);
    expect(got[0]).toMatchObject({ url: "https://relay.example.com/api/hooks/kuma", auth: `Bearer ${"s".repeat(40)}`, body: { heartbeat: { status: 0 }, monitor: { name: "Skyvault: Backup Failed", tags: [{ name: "client", value: "Example Co" }] } } });
    expect(String(got[0].body.monitor.id)).toMatch(/^9\d{11}$/); expect(JSON.stringify(got)).not.toContain("Client Secret Show");
    await a.heartbeat(); expect(kuma.at(-1)).toContain("status=up");
    a.resolve("copy_failed", "Client Secret Show"); await new Promise((r) => setTimeout(r, 10)); expect(got[1].body).toMatchObject({ heartbeat: { status: 1 }, monitor: { id: got[0].body.monitor.id } });
  });
  it("sends the weekly report through SMTP2GO on time, once, with no names", async () => {
    db.set("notify", { ...DEFAULT_NOTIFY, emailFrom: "skyvault@example.com", emailTo: ["me@example.com"] }); vault.set("smtp2go_key", "k"); engine.enqueue(1, "copy"); await settle();
    const go = () => reportDue(db, alerts, engine, join(dir, "backup"), clock); expect(await go()).toBeNull(); const due = db.get("nextReport", 0); expect(new Date(due).getDay()).toBe(1); expect(due).toBe(nextOn(1, "08:00", clock));
    clock = due + 1000; expect(await go()).toBe(true); expect(await go()).toBeNull();
    const m = JSON.parse(sent.at(-1)!.init.body); expect(m.html_body).toContain("Copied This Week"); expect(m.text_body).toContain("Last Good Backup"); expect(JSON.stringify(m)).not.toMatch(/Client Secret Show|\.mov|\u2014/);
  });
  it("guesses when storage fills up only with enough history", async () => {
    const day = Math.floor(clock / 86_400_000); expect(fullOn(db, clock)).toBeNull();
    for (let i = 10; i >= 0; i--) db.run("INSERT INTO space VALUES(?,?,?)", day - i, 50e12 - i * 1e12, 100e12);
    expect(Math.round((fullOn(db, clock)! - clock) / 86_400_000)).toBe(45); expect((await buildReport(db, engine, join(dir, "backup"), clock)).text).toMatch(/Full Around: \w+ \d+, 2027/);
  });
});

describe("web: sign-in, roles and the tunnel door", () => {
  let lan: Server, tun: Server, base: string, tbase: string, auth: Auth, mfa: Mfa, log: string, signKey: CryptoKey;
  const AUD = "a".repeat(64), PW = "a long test password";
  const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as any).port}`)));
  const call = (b: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(b + "/api/v1" + path, { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(method !== "GET" ? { Origin: b } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const token = (email: string, aud = AUD) => new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k" }).setSubject("u1").setIssuer("https://t.cloudflareaccess.com").setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(signKey);
  beforeEach(async () => {
    log = ""; const k = await generateKeyPair("RS256"); signKey = k.privateKey; const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(k.publicKey)), kid: "k", alg: "RS256" }] });
    mfa = createMfa(db, vault); auth = createAuth(db, mfa, (s) => { log += s; }, Date.now, (c) => createVerifier(c, jwks)); auth.newCode();
    const app = createApp({ db, vault, alerts, auth, engine, mfa, files: createFiles(db, join(dir, "backup")), backup: join(dir, "backup"), publicDir: join(__dirname, "../public") });
    lan = createServer((q, s) => void app(q, s, "lan")); tun = createServer((q, s) => void app(q, s, "tunnel")); base = await listen(lan); tbase = await listen(tun);
  });
  afterEach(() => { lan.close(); tun.close(); lan.closeAllConnections(); tun.closeAllConnections(); });
  let secret = "";
  const codeNow = () => { db.set("totpStep", 0); return totpAt(secret, Math.floor(Date.now() / 30_000)); };
  const claim = async () => { const x = await claimOnly(); secret = (await (await call(base, "POST", "/mfa/start", {}, { cookie: x.cookie })).json()).secret; const c = await (await call(base, "POST", "/mfa/confirm", { code: codeNow() }, { cookie: x.cookie })).json(); return { ...x, recovery: c.recovery as string[] }; };
  const claimOnly = async () => { const code = /code:\s+(\S+)/.exec(log)![1]; const r = await call(base, "POST", "/claim", { code, username: "me@example.com", password: PW }); return { r, cookie: r.headers.get("set-cookie")!.split(";")[0] }; };

  it("needs the setup code, and only works once", async () => {
    expect((await call(base, "POST", "/claim", { code: "AAAA-BBBB-CCCC", username: "x@example.com", password: PW })).status).toBe(403);
    const code = /code:\s+(\S+)/.exec(log)![1], { r } = await claimOnly(); expect(r.status).toBe(200); expect(r.headers.get("set-cookie")).toMatch(/Secure; HttpOnly; SameSite=Strict/);
    expect((await call(base, "POST", "/claim", { code, username: "x@example.com", password: PW })).status).toBe(403);
  });
  it("protects every route, refuses other origins, and slows guessing", async () => {
    for (const [m, p] of [["GET", "/status"], ["GET", "/settings"], ["GET", "/runs"], ["GET", "/audit"], ["POST", "/finish"], ["PUT", "/shade"]]) expect((await call(base, m, p, m === "GET" ? undefined : {})).status, p).toBe(401);
    const { cookie } = await claim();
    expect((await call(base, "GET", "/status", undefined, { cookie })).status).toBe(200);
    expect((await call(base, "PUT", "/pause", { paused: true }, { cookie, Origin: "https://evil.example" })).status).toBe(403);
    for (let i = 0; i < 5; i++) expect((await call(base, "POST", "/signin", { username: "me@example.com", password: "wrong" })).status).toBe(401);
    expect((await call(base, "POST", "/signin", { username: "me@example.com", password: PW })).status).toBe(429);
  });
  it("opens nothing until the authenticator is on, then needs a code at every sign-in", async () => {
    const { cookie } = await claimOnly();
    expect((await call(base, "GET", "/status", undefined, { cookie })).status).toBe(403);
    const s1 = (await (await call(base, "POST", "/mfa/start", {}, { cookie })).json()).secret;
    expect((await call(base, "POST", "/mfa/confirm", { code: "000000" }, { cookie })).status).toBe(400);
    secret = s1; const { recovery } = await (await call(base, "POST", "/mfa/confirm", { code: codeNow() }, { cookie })).json(); expect(recovery.length).toBe(8);
    expect((await call(base, "GET", "/status", undefined, { cookie })).status).toBe(200);
    const signin = async () => { const r = await call(base, "POST", "/signin", { username: "me@example.com", password: PW }); expect(r.headers.get("set-cookie")).toBeNull(); return (await r.json()).step as string; };
    const code = codeNow(), a = await signin(), ok = await call(base, "POST", "/signin/code", { step: a, code }); expect(ok.status).toBe(200); expect(ok.headers.get("set-cookie")).toContain("HttpOnly");
    expect((await call(base, "POST", "/signin/code", { step: await signin(), code })).status).toBe(401); // the same code twice
    expect((await call(base, "POST", "/signin/code", { step: await signin(), code: recovery[0] })).status).toBe(200);
    expect((await call(base, "POST", "/signin/code", { step: await signin(), code: recovery[0] })).status).toBe(401);
    expect((await call(base, "POST", "/signin/code", { step: "made-up", code: recovery[1] })).status).toBe(401);
    expect((await call(base, "POST", "/mfa/start", {}, { cookie })).status).toBe(403); // changing it needs a current code
  });
  it("wrong codes slow sign-in down, and a reset owner loses the old authenticator", async () => {
    await claim(); const step = (await (await call(base, "POST", "/signin", { username: "me@example.com", password: PW })).json()).step;
    for (let i = 0; i < 5; i++) expect((await call(base, "POST", "/signin/code", { step, code: "123" })).status).toBe(401);
    expect((await call(base, "POST", "/signin/code", { step, code: codeNow() })).status).toBe(429);
    db.set("reclaim", true); log = ""; auth.newCode(); await claimOnly(); expect(mfa.enrolled()).toBe(false);
  });
  it("refuses a made-up passkey", async () => {
    await claim(); await call(base, "POST", "/signin/passkey/options", {});
    expect((await call(base, "POST", "/signin/passkey", { response: { id: "nope" } })).status).toBe(401);
  });
  it("restore: lists, searches, finds older versions and downloads, for admins only and only inside the backup", async () => {
    engine.enqueue(1, "copy"); await settle(); shade("October/clip one.mov", "changed!"); clock += 60_000; engine.enqueue(1, "copy"); await settle();
    const { cookie } = await claim(), c = { cookie }, post = async (p: string, b: unknown, h = c as Record<string, string>) => call(base, "POST", p, b, h);
    expect((await (await post("/files/list", { path: "drives/main", page: 1 })).json()).items.map((x: any) => x.name)).toEqual(["July", "October"]);
    expect((await (await post("/files/search", { path: "drives", words: "ONE clip", page: 1 })).json()).items.map((x: any) => x.path)).toEqual(["drives/main/October/clip one.mov"]);
    const old = (await (await post("/files/older", { path: "drives/main/October/clip one.mov", page: 1 })).json()).items; expect(old.length).toBe(1);
    const get = async (path: string, h = {}) => { const { token } = await (await post("/files/link", { path })).json(); return fetch(`${base}/api/v1/files/get/${token}`, { headers: { cookie, ...h } }); };
    const f = await get("drives/main/October/clip one.mov"); expect(await f.text()).toBe("changed!"); expect(f.headers.get("content-disposition")).toContain("clip%20one.mov");
    expect(await (await get(old[0].path)).text()).toBe("aaaa");
    const part = await get("drives/main/October/clip one.mov", { range: "bytes=2-4" }); expect([part.status, await part.text()]).toEqual([206, "ang"]);
    symlinkSync("/etc", join(dir, "backup/drives/main/link"));
    for (const p of ["../data", "drives/../../data/master.key", "/etc/passwd", ".skyvault-target", "drives/main/link/passwd", "drives/main/link"]) { expect((await post("/files/link", { path: p })).status, p).toBe(404); expect((await post("/files/list", { path: p, page: 1 })).status, p).toBe(404); }
    const { token } = await (await post("/files/link", { path: "drives/main/July/x.mov" })).json(); expect((await fetch(`${base}/api/v1/files/get/${token}`)).status).toBe(401);
    expect(JSON.stringify(db.all("SELECT * FROM audit"))).not.toContain("clip");
    db.set("access", { teamDomain: "t.cloudflareaccess.com", aud: AUD, admins: [] }); expect((await call(tbase, "POST", "/files/list", { path: "drives", page: 1 }, { "cf-access-jwt-assertion": await token2() })).status).toBe(403);
  });
  const token2 = () => token("v@example.com");
  it("keeps the cold report and drills to admins, and takes no odd input", async () => {
    engine.enqueue(1, "copy"); await settle(); const { cookie } = await claim(), v = { "cf-access-jwt-assertion": "" };
    expect((await call(base, "POST", "/cold", { months: 12 }, { cookie })).status).toBe(200); expect((await call(base, "POST", "/cold", { months: 7 }, { cookie })).status).toBe(400);
    expect((await call(base, "PUT", "/drill", { on: true, day: 31 }, { cookie })).status).toBe(400); expect((await call(base, "POST", "/drills", {}, { cookie })).status).toBe(200); expect((await call(base, "POST", "/drills", {}, { cookie })).status).toBe(409);
    db.set("access", { teamDomain: "t.cloudflareaccess.com", aud: AUD, admins: [] }); v["cf-access-jwt-assertion"] = await token("v@example.com");
    for (const [m, p] of [["POST", "/cold"], ["POST", "/cold/csv"], ["GET", "/drills"], ["POST", "/drills"]]) expect((await call(tbase, m, p, m === "GET" ? undefined : { months: 12 }, v)).status, p).toBe(403);
  });
  it("speed changes need an admin, a running copy and a sane number", async () => {
    const { cookie } = await claim(); expect((await call(base, "PUT", "/speed", { mode: "full" }, { cookie })).status).toBe(409); expect((await call(base, "PUT", "/speed", { mode: "fixed", MBps: 0 }, { cookie })).status).toBe(400); expect((await call(base, "PUT", "/speed/files", { transfers: 99 }, { cookie })).status).toBe(400);
    expect((await call(base, "PUT", "/speed/files", { transfers: 16 }, { cookie })).status).toBe(200); expect((await (await call(base, "GET", "/settings", undefined, { cookie })).json()).plan.transfers).toBe(16);
    db.set("access", { teamDomain: "t.cloudflareaccess.com", aud: AUD, admins: [] }); expect((await call(tbase, "PUT", "/speed", { mode: "full" }, { "cf-access-jwt-assertion": await token("v@example.com") })).status).toBe(403);
  });
  it("never gives a secret back", async () => {
    const { cookie } = await claim(); vault.set("kuma_url", "https://kuma.example/api/push/TOPSECRET");
    const text = (await Promise.all(["/settings", "/status", "/audit"].map(async (p) => (await call(base, "GET", p, undefined, { cookie })).text()))).join("");
    expect(text).not.toMatch(new RegExp(`good-key-123|TOPSECRET|${secret}`));
    const t = await (await call(base, "POST", "/shade/test", { apiKey: "wrong-key-1", driveId: DRIVE }, { cookie })).json(); expect(t).toEqual({ ok: false, reason: "key_refused" });
  });
  it("tunnel door: closed until Access is set, then viewers look and admins change", async () => {
    expect((await fetch(tbase + "/")).status).toBe(403); expect((await fetch(tbase + "/api/health")).status).toBe(200);
    db.set("access", { teamDomain: "t.cloudflareaccess.com", aud: AUD, admins: ["boss@example.com"] });
    const h = async (e: string, a?: string) => ({ "cf-access-jwt-assertion": await token(e, a) });
    expect((await call(tbase, "GET", "/status", undefined, await h("v@example.com"))).status).toBe(200);
    expect((await call(tbase, "GET", "/settings", undefined, await h("v@example.com"))).status).toBe(403);
    expect((await call(tbase, "PUT", "/pause", { paused: false }, await h("v@example.com"))).status).toBe(403);
    expect((await call(tbase, "PUT", "/pause", { paused: false }, await h("boss@example.com"))).status).toBe(200);
    expect((await call(tbase, "GET", "/status", undefined, await h("boss@example.com", "b".repeat(64)))).status).toBe(403);
    const { cookie } = await claim(); expect((await call(tbase, "GET", "/status", undefined, { cookie })).status).toBe(403);
  });
  it("sends strict headers, stays out of search, and serves only listed files", async () => {
    const r = await fetch(base + "/"); expect(r.headers.get("content-security-policy")).toContain("default-src 'none'"); expect(r.headers.get("x-robots-tag")).toContain("noindex");
    for (const p of ["/../src/main.ts", "/package.json", "/..%2f..%2fetc%2fpasswd"]) expect((await fetch(base + p)).status).toBe(404);
  });
});
