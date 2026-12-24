import type { Db } from "./db.ts";
import type { Alerts } from "./alerts.ts";
import type { Engine } from "./engine.ts";
import { drillDue, noteSpace, reportDue } from "./report.ts";
import { watchSnapshots } from "./snapshots.ts";

// The slow checks: key end date, snapshots, space history, the weekly report, and tickets that still need to go out.

const DAY = 86_400_000;
export function keyDaysLeft(expires: string, now: number): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(expires);
  return m ? Math.floor((new Date(+m[1], +m[2] - 1, +m[3] + 1).getTime() - now) / DAY) : null;
}
export function watchKey(db: Db, alerts: Alerts, now: number) {
  const left = keyDaysLeft(db.get("keyExpires", ""), now);
  const on = left === null || left > 30 ? null : left > 7 ? "key_30" : left > 1 ? "key_7" : "key_1";
  // Moving from the 30 day alert to the 7 day one isn't a fix, so nobody hears "All Clear" for it.
  for (const c of ["key_30", "key_7", "key_1"] as const) if (c !== on) alerts.resolve(c, "", on !== null);
  if (on) alerts.raise(on, "");
}
export async function watchAll(db: Db, alerts: Alerts, engine: Engine, backup: string, now: number = Date.now()) {
  await alerts.tickets();
  if (!db.get("ready", false)) return;
  watchKey(db, alerts, now);
  if (engine.targetReady()) { await watchSnapshots(db, alerts, backup, now); await noteSpace(db, engine, now); }
  await drillDue(db, alerts, now);
  await reportDue(db, alerts, engine, backup, now);
}
