import { request } from "node:http";
import type { Db } from "./db.ts";
import { getPlan, workTime, type Plan } from "./settings.ts";

// Auto speed. The copy itself is the speed test: lift the limit for a few seconds, see what really comes through, then settle at 80 percent.
// Nothing outside of Shade is contacted, and no data is wasted, because the test copies real footage.

export type Remote = { socket: string; user: string; pass: string };
export type Choice = { mode: "auto" } | { mode: "slow" } | { mode: "full" } | { mode: "fixed"; MBps: number };
export type Line = { at: number; bps: number };
const FLOOR = 5e6, EVERY = 30 * 60_000, SOON = 2 * 60_000;

// rclone can be talked to while it runs, through a private socket. These two calls are the only ones Skyvault can make:
// read the counters, and set the speed. A test checks this file for anything else.
const CALLS = ["core/stats", "core/bwlimit"] as const;
export function ask(r: Remote, call: (typeof CALLS)[number], body: Record<string, unknown> = {}): Promise<any> {
  if (!CALLS.includes(call)) throw new Error("call_not_allowed");
  return new Promise((resolve, reject) => {
    const q = request({ socketPath: r.socket, path: `/${call}`, method: "POST", timeout: 5000, headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(`${r.user}:${r.pass}`).toString("base64") } }, (s) => {
      let t = ""; s.setEncoding("utf8"); s.on("data", (c) => { t += c; }); s.on("error", reject);
      s.on("end", () => { try { if (s.statusCode !== 200) throw new Error("refused"); resolve(JSON.parse(t)); } catch (e) { reject(e); } });
    });
    q.on("timeout", () => q.destroy(new Error("timeout"))); q.on("error", reject);
    q.end(JSON.stringify(body));
  });
}
const rate = (bps: number) => (bps ? `${Math.max(1, Math.round(bps / 1024))}K` : "off");
export const getLine = (db: Db): Line | null => db.get<Line | null>("line", null);
export const getChoice = (db: Db): Choice => db.get<Choice>("speedChoice", { mode: "auto" });

// What the speed should be right now, in bytes per second. Zero means no limit.
export function target(plan: Plan, choice: Choice, line: Line | null, now: number): number {
  const known = line?.bps ?? plan.workMBps * 1e6;
  if (choice.mode === "full") return 0;
  if (choice.mode === "fixed") return choice.MBps * 1e6;
  if (choice.mode === "slow") return Math.max(FLOOR, known * 0.25);
  if (!workTime(plan, now)) return 0;
  return plan.autoSpeed && line ? Math.max(FLOOR, (line.bps * plan.autoPercent) / 100) : plan.workMBps * 1e6;
}

export type Speed = ReturnType<typeof createSpeed>;
export function createSpeed(db: Db, now: () => number = Date.now, wait = { settle: 5000, measure: 15_000 }) {
  let remote: Remote | null = null, applied: number | null = null, busy = false, testing = false, wanted = false, next = 0, working = false;
  const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function set(r: Remote, bps: number) { await ask(r, "core/bwlimit", { rate: rate(bps) }); if (remote === r) { applied = bps; working = true; } }
  async function test(r: Remote) {
    testing = true;
    try {
      await set(r, 0); await nap(wait.settle);
      const a = await ask(r, "core/stats", { short: true }), t = performance.now(); await nap(wait.measure);
      const b = await ask(r, "core/stats", { short: true }), bps = (Number(b.bytes) - Number(a.bytes)) / ((performance.now() - t) / 1000);
      // Next to nothing moved: it was listing or comparing, so this says nothing about the line. Try again soon.
      if (!(bps > 1e6)) { next = now() + SOON; return; }
      db.set("line", { at: now(), bps: Math.round(bps) } satisfies Line);
      db.set("lineHistory", [...db.get<Line[]>("lineHistory", []), { at: now(), bps: Math.round(bps) }].slice(-48));
      next = now() + EVERY; wanted = false;
    } catch (e) { next = now() + SOON; throw e; } finally { testing = false; }
  }
  return {
    attach(r: Remote) { remote = r; applied = null; working = false; next = 0; },
    detach() { remote = null; applied = null; working = false; wanted = false; },
    // Called every few seconds while a copy runs. If rclone can't be reached, the limit it started with still holds.
    async step(moving: boolean) {
      const r = remote;
      if (!r || busy) return;
      busy = true;
      try {
        const plan = getPlan(db), choice = getChoice(db);
        const due = wanted || (plan.autoSpeed && choice.mode === "auto" && workTime(plan, now()) && now() >= next);
        if (due && moving) await test(r);
        const t = target(getPlan(db), getChoice(db), getLine(db), now());
        if (remote === r && (applied === null || Math.abs(applied - t) > 1024)) await set(r, t);
      } catch { if (remote === r) { applied = null; working = false; } // Not open yet, or just ended. Try again in a few seconds
      } finally { busy = false; }
    },
    testNow() { if (!remote) return false; wanted = true; return true; },
    choose(c: Choice) { db.set("speedChoice", c); },
    // rclone's own clock may have changed the limit at the start or end of the work day, so set it again now and then.
    refresh() { applied = null; },
    view: () => ({ choice: getChoice(db), line: getLine(db), limit: applied, live: working, testing, waiting: wanted, work: workTime(getPlan(db), now()), history: db.get<Line[]>("lineHistory", []) }),
  };
}
