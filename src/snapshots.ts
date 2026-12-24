import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "./db.ts";
import type { Alerts } from "./alerts.ts";

// Watches TrueNAS snapshots without a TrueNAS key. ZFS shows them, read only, in a hidden folder at the top of the dataset.
// Only names are read. The date comes from the TrueNAS name, such as auto-2026-12-21_00-00.

export type Snapshots = { state: "ok" | "late" | "none" | "unseen"; newest: number | null; count: number };
const LATE = 36 * 3_600_000;
export function snapshotTime(name: string): number | null {
  const m = /(\d{4})-(\d\d)-(\d\d)[_T-](\d\d)[-:.]?(\d\d)/.exec(name);
  const t = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
}
export async function readSnapshots(backup: string, now: number): Promise<Snapshots> {
  let names: string[];
  try { names = await readdir(join(backup, ".zfs", "snapshot")); } catch { return { state: "unseen", newest: null, count: 0 }; }
  const times = names.map(snapshotTime).filter((t): t is number => t !== null && t <= now + 3_600_000);
  if (!times.length) return { state: "none", newest: null, count: 0 };
  const newest = Math.max(...times);
  return { state: now - newest > LATE ? "late" : "ok", newest, count: times.length };
}
export async function watchSnapshots(db: Db, alerts: Alerts, backup: string, now: number): Promise<Snapshots> {
  const s = await readSnapshots(backup, now);
  // A day and a half of grace after setup, so there's time to add the snapshot task.
  if (!db.get("readyAt", 0)) db.set("readyAt", now);
  const grace = now - db.get("readyAt", now) < LATE;
  const before = db.get("snapshotCount", 0);
  if (before >= 4 && s.count < before / 2 && s.state !== "unseen") alerts.raise("snapshots_dropped", "");
  if (s.state !== "unseen") db.set("snapshotCount", s.count);
  if (s.state === "ok") { alerts.resolve("snapshots_late", ""); alerts.resolve("snapshots_unseen", ""); }
  else if (!grace) alerts.raise(s.state === "unseen" ? "snapshots_unseen" : "snapshots_late", "");
  return s;
}
