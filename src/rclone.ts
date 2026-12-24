import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

// The one place Skyvault starts a program. It starts rclone and nothing else, with an argument list (never a shell).
//
// THE SAFETY RULE: Shade is only ever read. rclone deletes at Shade skip the trash and can't be undone, so the four commands
// below are the only ones that can be built, Shade is always the SOURCE, and there is no way to pass a free-form flag.
// sync, move, delete, purge, dedupe, rmdirs, cleanup and rcat don't exist here. A test checks this file for them.

export const COMMANDS = ["version", "lsf", "copy", "check"] as const;
const SHADE = "shade:";
const LOG = ["--use-json-log", "--log-level", "INFO", "--stats", "5s", "--stats-log-level", "NOTICE"];
const NET = ["--retries", "3", "--low-level-retries", "10", "--timeout", "5m", "--contimeout", "1m"];

export type Compare = { sizeOnly: boolean };
function localPath(p: string): string {
  if (!p.startsWith("/") || p.includes("\0") || p.split("/").includes("..")) throw new Error("bad_path");
  return p;
}
// A folder inside Shade, given by the person. It's data: it can't become a flag because it always follows "shade:".
export function shadePath(folder = ""): string {
  const f = folder.replace(/^\/+|\/+$/g, "");
  if (f.length > 500 || /[\0\r\n]/.test(f) || f.split("/").some((x) => x === "..")) throw new Error("bad_folder");
  return SHADE + f;
}
export const argv = {
  version: () => ["version"],
  folders: (config: string) => ["lsf", shadePath(), "--dirs-only", "--max-depth", "1", "--config", localPath(config), "--retries", "1", "--low-level-retries", "2", "--contimeout", "20s", "--timeout", "60s"],
  // Names, sizes and dates of everything in the drive, for the Rename Guard.
  list: (config: string) => ["lsf", shadePath(), "-R", "--files-only", "--format", "tsp", "--config", localPath(config), ...NET],
  copy: (o: { config: string; folder?: string; list?: string; dest: string; versions: string; transfers: number; bwlimit: string; socket?: string } & Compare) => {
    const dest = localPath(o.dest), versions = localPath(o.versions);
    if ((versions + "/").startsWith(dest + "/") || (dest + "/").startsWith(versions + "/")) throw new Error("overlap");
    if (!/^[A-Za-z0-9:,. -]*$/.test(o.bwlimit)) throw new Error("bad_limit");
    return ["copy", shadePath(o.folder), dest, "--backup-dir", versions, "--config", localPath(o.config), "--transfers", String(o.transfers), "--checkers", "16",
      ...(o.bwlimit ? ["--bwlimit", o.bwlimit] : []), ...(o.sizeOnly ? ["--size-only"] : ["--modify-window", "2s"]), ...(o.list ? ["--files-from-raw", localPath(o.list)] : []), ...(o.socket ? ["--rc", "--rc-addr", `unix://${localPath(o.socket)}`] : []), ...LOG, ...NET];
  },
  check: (o: { config: string; dest: string }) =>
    ["check", shadePath(), localPath(o.dest), "--size-only", "--combined", "-", "--checkers", "16", "--config", localPath(o.config), ...LOG, ...NET],
  deepCheck: (o: { config: string; dest: string; list: string; bwlimit: string }) => {
    if (!/^[A-Za-z0-9:,. -]*$/.test(o.bwlimit)) throw new Error("bad_limit");
    return ["check", shadePath(), localPath(o.dest), "--one-way", "--download", "--files-from-raw", localPath(o.list), "--combined", "-", "--config", localPath(o.config), ...(o.bwlimit ? ["--bwlimit", o.bwlimit] : []), ...LOG, ...NET];
  },
};

export type Stats = { bytes: number; totalBytes: number; speed: number; eta: number | null; transfers: number; totalTransfers: number; checks: number; errors: number };
export type Result = { code: number | null; stopped: boolean; stats: Stats | null; problems: { path: string; problem: string }[]; reason: Reason };
export type Reason = "" | "key_refused" | "drive_not_found" | "rate_limited" | "network" | "disk_full" | "permission" | "other";

// Turns rclone's words into one of ours, so a key, address or file name can't leak through a message.
export function classify(text: string): Reason {
  const t = text.toLowerCase();
  if (/no space left|disk quota|quota exceeded/.test(t)) return "disk_full";
  if (/\b401\b|unauthori[sz]ed|invalid api key|\b403\b|forbidden/.test(t)) return "key_refused";
  if (/\b429\b|too many requests|rate limit/.test(t)) return "rate_limited";
  if (/\b404\b|directory not found|drive not found/.test(t)) return "drive_not_found";
  if (/permission denied|operation not permitted|read-only file system/.test(t)) return "permission";
  if (/no such host|connection refused|connection reset|i\/o timeout|\btls\b|network is unreachable|deadline exceeded|\b50[0-9]\b|\beof\b/.test(t)) return "network";
  return "other";
}

export type Handle = { done: Promise<Result>; stop: () => void };
export function start(bin: string, args: string[], on: { line?: (l: string) => void; stats?: (s: Stats) => void } = {}, remote?: { user: string; pass: string }): Handle {
  if (!(COMMANDS as readonly string[]).includes(args[0])) throw new Error("command_not_allowed");
  // Only what rclone needs. None of Skyvault's own environment is passed on.
  const env: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TZ: process.env.TZ ?? "UTC", ...(remote ? { RCLONE_RC_USER: remote.user, RCLONE_RC_PASS: remote.pass } : {}), ...(process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}), ...(process.env.APP_ENV === "test" && process.env.FAKE_SHADE ? { FAKE_SHADE: process.env.FAKE_SHADE } : {}) };
  const child: ChildProcess = spawn(bin, args, { shell: false, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] }); // ALLOW-SPAWN-RCLONE
  let stopped = false, stats: Stats | null = null, reason: Reason = "";
  const problems: Result["problems"] = [];
  const weigh = (r: Reason) => { if (!reason || reason === "other") reason = r; };
  const out = createInterface({ input: child.stdout! });
  out.on("line", (l) => on.line?.(l));
  const err = createInterface({ input: child.stderr! });
  err.on("line", (l) => {
    let j: any;
    try { j = JSON.parse(l); } catch { if (l.trim()) weigh(classify(l)); return; }
    if (j.stats) {
      const s = j.stats, n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
      stats = { bytes: n(s.bytes), totalBytes: n(s.totalBytes), speed: n(s.speed), eta: typeof s.eta === "number" ? s.eta : null, transfers: n(s.transfers), totalTransfers: n(s.totalTransfers), checks: n(s.checks), errors: n(s.errors) };
      on.stats?.(stats);
    } else if (j.level === "error" || j.level === "critical") {
      const r = classify(String(j.msg ?? ""));
      weigh(r);
      if (j.object && problems.length < 100) problems.push({ path: String(j.object).slice(0, 1000), problem: r });
    }
  });
  const done = new Promise<Result>((resolve) => {
    child.on("error", () => resolve({ code: null, stopped, stats, problems, reason: "other" }));
    child.on("close", (code) => resolve({ code, stopped, stats, problems, reason: code === 0 ? "" : reason || "other" }));
  });
  return { done, stop: () => { stopped = true; child.kill("SIGTERM"); setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 15_000).unref(); } };
}
