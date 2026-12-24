import type { Db } from "./db.ts";
import type { Alerts } from "./alerts.ts";
import type { Engine } from "./engine.ts";
import { CATALOG } from "./alerts.ts";
import { coldTotals, coverage } from "./index.ts";
import { getNotify, getReport, nextOn } from "./settings.ts";
import { readSnapshots } from "./snapshots.ts";

// The weekly email. Numbers only: no file, folder or drive names.

const DAY = 86_400_000;
export function bytes(n: number): string { const u = ["bytes", "KB", "MB", "GB", "TB", "PB"]; let i = 0; while (n >= 1000 && i < 5) { n /= 1000; i++; } return `${n.toLocaleString("en-US", { maximumFractionDigits: i > 2 ? 1 : 0 })} ${u[i]}`; }
const n = (x: number) => x.toLocaleString("en-US");
const date = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

// Once a day, remember how full the pool is.
export async function noteSpace(db: Db, engine: Engine, now: number) {
  const d = await engine.disk();
  if (d.ok) db.run("INSERT INTO space(day,used,total) VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET used=excluded.used, total=excluded.total", Math.floor(now / DAY), d.used, d.total);
}
// A straight line through the last four weeks. Needs a week of numbers first. Null means not enough yet, or not growing.
export function fullOn(db: Db, now: number): number | null {
  const r = db.all("SELECT day, used, total FROM space WHERE day>=? ORDER BY day", Math.floor(now / DAY) - 28);
  if (r.length < 7 || r.at(-1)!.day - r[0].day < 7) return null;
  const mx = r.reduce((s, x) => s + x.day, 0) / r.length, my = r.reduce((s, x) => s + x.used, 0) / r.length;
  const slope = r.reduce((s, x) => s + (x.day - mx) * (x.used - my), 0) / r.reduce((s, x) => s + (x.day - mx) ** 2, 0);
  if (slope <= 0) return null;
  const days = (r.at(-1)!.total * 0.95 - r.at(-1)!.used) / slope;
  return days > 3650 ? null : now + Math.max(0, days) * DAY;
}
type Tone = string[];
// One look for every report email. Callers pass fixed words and numbers only, never a file name.
function layout(top: string, headline: string, tone: Tone, rows: [string, string][], note: string): string {
  const cell = "padding:9px 0;border-bottom:1px solid #D3DCE5;font-size:15px;";
  return `<!doctype html><html lang="en-US"><body style="margin:0;background:#E9EEF3;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#12202C"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:14px;overflow:hidden"><tr><td style="background:#17222E;color:#E6EDF3;padding:16px 24px;font-weight:700;font-size:17px">${top}</td></tr><tr><td style="padding:24px"><div style="background:${tone[0]};color:${tone[1]};border-radius:10px;padding:14px 16px;font-size:19px;font-weight:700">${headline}</div>${note ? `<p style="font-size:15px;line-height:1.5">${note}</p>` : ""}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px">${rows.map(([a, b]) => `<tr><td style="${cell}color:#4A5B6D">${a}</td><td align="right" style="${cell}font-weight:600">${b}</td></tr>`).join("")}</table></td></tr><tr><td style="padding:0 24px 20px;font-size:13px;color:#4A5B6D">Built by <a href="https://harrisonward.com" style="color:#0F6BC4">Harrison Ward Technology</a></td></tr></table></td></tr></table></body></html>`;
}
export async function buildReport(db: Db, engine: Engine, backup: string, now: number) {
  const since = now - 7 * DAY, sum = (q: string, ...a: any[]) => Number(db.one(q, ...a)!.n ?? 0);
  const disk = await engine.disk(), snaps = await readSnapshots(backup, now), full = fullOn(db, now);
  const good = sum("SELECT COUNT(*) n FROM runs WHERE kind='copy' AND status='done' AND ended_at>?", since), bad = sum("SELECT COUNT(*) n FROM runs WHERE kind='copy' AND status='failed' AND ended_at>?", since);
  const open = db.all("SELECT code, severity FROM alerts WHERE resolved_at IS NULL"), last = sum("SELECT MAX(ended_at) n FROM runs WHERE kind='copy' AND status='done'");
  const drives = db.all("SELECT id FROM drives WHERE enabled=1"), checks = drives.map((d) => db.one("SELECT * FROM runs WHERE drive=? AND kind='check' AND status IN ('done','problems') ORDER BY id DESC LIMIT 1", d.id)).filter((x) => !!x);
  const expires = db.get("keyExpires", "");
  const critical = open.some((a) => a.severity === "critical");
  const headline = critical ? "Something Needs Fixing" : open.length ? "Something Needs a Look" : !last ? "Still Working on the First Backup" : "Your Footage Is Backed Up";
  const snap = { ok: `${n(snaps.count)} saved, newest ${snaps.newest ? date(snaps.newest) : ""}`, late: `Late. Newest is ${snaps.newest ? date(snaps.newest) : ""}`, none: "None found", unseen: "Can't be seen from here" }[snaps.state];
  const cov = drives.map((d) => coverage(db, d.id)).filter((x) => !!x), all = cov.reduce((s, x) => s + x!.bytes, 0), read = cov.reduce((s, x) => s + x!.readBytes, 0);
  const cold = coldTotals(db, now), year = cold.ages[1], dr = db.one("SELECT batch, MAX(at) at FROM drills"), drOk = dr?.at ? !db.one("SELECT 1 FROM drills WHERE batch=? AND ok=0", dr.batch) : false;
  const rows: [string, string][] = [
    ["Last Good Backup", last ? date(last) : "Not Yet"], ["Backups This Week", `${n(good)} finished, ${n(bad)} failed`],
    ["Copied This Week", `${n(sum("SELECT SUM(files) n FROM runs WHERE kind IN ('copy','trial') AND ended_at>?", since))} files, ${bytes(sum("SELECT SUM(bytes) n FROM runs WHERE kind IN ('copy','trial') AND ended_at>?", since))}`],
    ["Older Versions Kept", n(sum("SELECT SUM(replaced) n FROM runs WHERE ended_at>?", since))],
    ["Files That Match Shade", checks.length ? n(checks.reduce((s, c) => s + c!.matched, 0)) : "Not Checked Yet"], ["Missing or Different", checks.length ? n(checks.reduce((s, c) => s + c!.missing + c!.differ, 0)) : "Not Checked Yet"],
    ["Read in Full So Far", all ? `${bytes(read)} of ${bytes(all)} (${Math.floor((read / all) * 100)}%)` : "Not Started"], ["Last Restore Drill", dr?.at ? `${date(dr.at)}, ${drOk ? "passed" : "didn't pass"}` : "Not Yet"],
    ["Unchanged for a Year", cold.bytes ? `${bytes(year.bytes)} (${Math.floor((year.bytes / cold.bytes) * 100)}%)` : "Not Listed Yet"],
    ["Storage", disk.ok ? `${bytes(disk.used)} used (${disk.percent}%), ${bytes(disk.free)} free` : "Can't be read"], ["Full Around", full ? date(full) : "Not Enough History, or Not Growing"],
    ["TrueNAS Snapshots", snap], ["Shade Key Ends", expires ? date(new Date(`${expires}T12:00:00`).getTime()) : "No End Date Saved"], ["Alerts This Week", n(sum("SELECT COUNT(*) n FROM alerts WHERE opened_at>?", since))],
  ];
  const now_ = open.map((a) => CATALOG[a.code as keyof typeof CATALOG].title);
  const tone: Tone = critical ? ["#FBE3E1", "#B3261E"] : open.length ? ["#FFF0CC", "#7A4E00"] : ["#DDF3E7", "#0D6B40"];
  const html = layout("Skyvault Weekly Report", headline, tone, rows, now_.length ? `<strong>Open Now:</strong> ${now_.join(", ")}` : "");
  return { subject: `Skyvault Weekly Report: ${headline}`, html, text: `${headline}\n${now_.length ? `\nOpen now: ${now_.join(", ")}\n` : ""}\n${rows.map(([a, b]) => `${a}: ${b}`).join("\n")}\n\nBuilt by Harrison Ward Technology` };
}
// Sends when it's due. If the email can't go out, it tries again in an hour.
export async function reportDue(db: Db, alerts: Alerts, engine: Engine, backup: string, now: number): Promise<boolean | null> {
  const r = getReport(db);
  if (!r.on || !db.get("ready", false) || !getNotify(db).emailTo.length) return null;
  const due = db.get("nextReport", 0);
  if (!due) { db.set("nextReport", nextOn(r.day, r.at, now)); return null; }
  if (now < due) return null;
  const m = await buildReport(db, engine, backup, now), ok = await alerts.mail(m.subject, m.text, m.html, "weekly_report");
  db.set("nextReport", ok ? nextOn(r.day, r.at, now) : now + 3_600_000);
  return ok;
}

// The proof email after a restore drill. Files are numbered, not named. The fingerprint (SHA-256) lets anybody check a file later.
export function buildDrill(db: Db, batch: number) {
  const list = db.all("SELECT * FROM drills WHERE batch=? ORDER BY id", batch), files = list.flatMap((d) => JSON.parse(d.detail) as { ok: boolean; size: number; sha256: string }[]);
  const good = files.filter((f) => f.ok).length, ok = list.length > 0 && list.every((d) => d.ok), size = list.reduce((s, d) => s + d.bytes, 0), ms = list.reduce((s, d) => s + d.ms, 0);
  const headline = ok ? "Restore Drill Passed" : "Restore Drill Didn't Pass";
  const rows: [string, string][] = [["Date", date(batch)], ["Drives Tested", n(list.length)], ["Files Restored", n(files.filter((f) => f.sha256).length)], ["Matched Shade Byte for Byte", `${n(good)} of ${n(files.length)}`], ["Data Restored", bytes(size)], ["Restore Speed", ms ? `${bytes(size / (ms / 1000))} per second` : "Not Measured"],
    ...files.slice(0, 15).map((f, i): [string, string] => [`File ${i + 1}, ${bytes(f.size)}`, f.ok ? `Match, ${f.sha256.slice(0, 16)}` : "No Match"])];
  const note = "Skyvault restored these files from the backup to a scratch folder, compared every byte with the original in Shade, then removed the scratch copies.";
  return { ok, subject: `Skyvault: ${headline}`, html: layout("Skyvault Restore Drill", headline, ok ? ["#DDF3E7", "#0D6B40"] : ["#FBE3E1", "#B3261E"], rows, note), text: `${headline}\n\n${note}\n\n${rows.map(([a, b]) => `${a}: ${b}`).join("\n")}\n\nBuilt by Harrison Ward Technology` };
}
// Goes out once every drive in the drill is finished.
export async function drillDue(db: Db, alerts: Alerts, now: number): Promise<boolean | null> {
  const batch = db.get("drillBatch", 0);
  if (!batch || db.get("drillMailed", true) || now < db.get("drillRetry", 0) || !getNotify(db).emailTo.length) return null;
  if (db.one("SELECT 1 FROM runs WHERE kind='drill' AND status IN ('queued','running')") || !db.one("SELECT 1 FROM drills WHERE batch=?", batch)) return null;
  const m = buildDrill(db, batch), ok = await alerts.mail(m.subject, m.text, m.html, "restore_drill");
  if (ok) db.set("drillMailed", true); else db.set("drillRetry", now + 3_600_000);
  return ok;
}
