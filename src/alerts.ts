import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import type { Vault } from "./seal.ts";
import { seal, unseal } from "./seal.ts";
import { getNotify } from "./settings.ts";
import { sendWebPush, type Vapid } from "./webpush.ts";
import { allowedPushEndpoint } from "./push-hosts.ts";

// Every message is a fixed sentence. Emails, texts and push never carry a file, folder or drive name.

type Info = { severity: "critical" | "warning"; title: string; body: string };
export const CATALOG = {
  key_refused: { severity: "critical", title: "Shade Refused The Key", body: "Backups are paused until the Shade key is replaced in Settings. The key may have expired." },
  copy_failed: { severity: "critical", title: "Backup Failed", body: "A backup failed after several tries. Open Skyvault to see why." },
  check_failed: { severity: "warning", title: "Check Couldn't Finish", body: "Skyvault couldn't compare the backup with Shade. Open Skyvault to see why." },
  check_problems: { severity: "critical", title: "Backup Doesn't Match Shade", body: "Some files are missing or different, even after a second copy. Open Skyvault for the list." },
  content_mismatch: { severity: "critical", title: "File Contents Don't Match", body: "A deep check found a file whose contents differ from Shade. Open Skyvault to review it." },
  drill_failed: { severity: "critical", title: "Restore Drill Didn't Pass", body: "Some files couldn't be restored, or didn't match Shade byte for byte. Open Skyvault to see which ones." },
  mass_change: { severity: "critical", title: "Unusual Number Of Changed Files", body: "Many files in Shade changed at once. The older versions are saved. Check that this was expected." },
  overdue: { severity: "critical", title: "Backup Overdue", body: "There hasn't been a finished backup in more than two days." },
  stalled: { severity: "warning", title: "Backup Is Stuck", body: "Nothing has moved for 30 minutes. Skyvault will restart the copy if it stays stuck." },
  target_missing: { severity: "critical", title: "Backup Storage Is Missing", body: "The TrueNAS dataset isn't there. It may be locked. Backups are stopped so nothing lands on the wrong disk." },
  mass_gone: { severity: "critical", title: "Many Files Deleted in Shade", body: "A lot of files vanished from Shade since the last backup. Your copies are safe. Check that this was expected." },
  moved_files: { severity: "warning", title: "Footage Was Moved in Shade", body: "A large folder looks renamed or moved. Skyvault is holding it, so it doesn't download everything again. Open Skyvault to choose." },
  snapshots_late: { severity: "critical", title: "TrueNAS Snapshots Stopped", body: "There's no snapshot from the last day and a half. Check Periodic Snapshot Tasks in TrueNAS." },
  snapshots_dropped: { severity: "critical", title: "Snapshots Disappeared", body: "More than half of the TrueNAS snapshots are gone. If nobody cleaned them up, treat this as an attack." },
  snapshots_unseen: { severity: "warning", title: "Can't See Snapshots", body: "Skyvault can't find the snapshot folder on the backup dataset, so it can't watch them. Check them by hand in TrueNAS." },
  key_30: { severity: "warning", title: "Shade Key Ends Within 30 Days", body: "Make a new Shade key soon, then paste it in Settings." },
  key_7: { severity: "critical", title: "Shade Key Ends Within 7 Days", body: "Make a new Shade key this week, then paste it in Settings." },
  key_1: { severity: "critical", title: "Shade Key Ends Now", body: "Backups stop when this key ends. Make a new one today, then paste it in Settings." },
  disk_warning: { severity: "warning", title: "Storage Is Over 80 Percent Full", body: "Plan more space soon. ZFS slows down as it fills up." },
  disk_critical: { severity: "critical", title: "Storage Is Almost Full", body: "Backup storage is over 90 percent full. Copies stop before it fills up." },
} satisfies Record<string, Info>;
export type Code = keyof typeof CATALOG;
export type Message = { title: string; body: string; critical: boolean; code: string };
export type Channel = "email" | "sms" | "push" | "kuma" | "relay";
type Http = typeof fetch;

export type Alerts = ReturnType<typeof createAlerts>;
export function createAlerts(db: Db, vault: Vault, http: Http = fetch, now: () => number = Date.now) {
  const log = (channel: Channel, code: string, ok: boolean) => { db.run("INSERT INTO sends(at,channel,code,ok) VALUES(?,?,?,?)", now(), channel, code, ok ? 1 : 0); return ok; };
  const limit = () => AbortSignal.timeout(15_000);

  const email = (m: Message) => mail(`Skyvault: ${m.title}`, `${m.title}\n\n${m.body}\n\nSkyvault\nBuilt by Harrison Ward Technology`, undefined, m.code);
  async function mail(subject: string, text: string, html: string | undefined, code: string): Promise<boolean | null> {
    const n = getNotify(db), key = vault.get("smtp2go_key");
    if (!key || !n.emailFrom || !n.emailTo.length) return null;
    try {
      const res = await http("https://api.smtp2go.com/v3/email/send", {
        method: "POST", redirect: "error", signal: limit(), headers: { "Content-Type": "application/json", "X-Smtp2go-Api-Key": key },
        body: JSON.stringify({ sender: `Skyvault <${n.emailFrom}>`, to: n.emailTo, subject, text_body: text, ...(html ? { html_body: html } : {}) }),
      });
      // SMTP2GO answers 200 even when it didn't send, so the body decides.
      const j = (await res.json()) as { data?: { succeeded?: number; failed?: number } };
      return log("email", code, res.ok && (j.data?.succeeded ?? 0) > 0 && !j.data?.failed);
    } catch { return log("email", code, false); }
  }
  async function sms(m: Message): Promise<boolean | null> {
    const n = getNotify(db), secret = vault.get("twilio_secret");
    if (!secret || !n.twilioAccount || !n.twilioKeySid || !n.smsFrom || !n.smsTo.length) return null;
    const today = db.one("SELECT COUNT(*) n FROM sends WHERE channel='sms' AND at>?", now() - 86_400_000)!.n;
    if (today >= 20) return false;
    let ok = true;
    for (const to of n.smsTo) {
      try {
        const res = await http(`https://api.twilio.com/2010-04-01/Accounts/${n.twilioAccount}/Messages.json`, {
          method: "POST", redirect: "error", signal: limit(),
          headers: { Authorization: "Basic " + Buffer.from(`${n.twilioKeySid}:${secret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ To: to, From: n.smsFrom, Body: `Skyvault: ${m.title}. ${m.body}` }).toString(),
        });
        ok = log("sms", m.code, res.ok) && ok;
      } catch { ok = log("sms", m.code, false); }
    }
    return ok;
  }
  function vapid(): Vapid | null {
    const publicKey = db.get("vapidPublic", ""), privateKey = vault.get("vapid_private");
    return publicKey && privateKey ? { subject: "https://harrisonward.com", publicKey, privateKey } : null;
  }
  async function push(m: Message): Promise<boolean | null> {
    const v = vapid(), rows = db.all("SELECT * FROM push WHERE active=1");
    if (!v || !rows.length) return null;
    let ok = true;
    for (const r of rows) {
      const target = JSON.parse(unseal(vault.key, `push:${r.id}`, r.sealed));
      const s = await sendWebPush(target, { t: m.title, b: m.body, a: m.code }, v, { http, urgency: m.critical ? "high" : "normal" });
      if (s.outcome === "expired") db.run("UPDATE push SET active=0, sealed='' WHERE id=?", r.id);
      ok = log("push", m.code, s.outcome === "accepted") && ok;
    }
    return ok;
  }
  // Uptime Kuma hears from us every few minutes. If Skyvault or the whole NAS goes quiet, Kuma raises the alarm.
  async function heartbeat(): Promise<boolean | null> {
    const base = vault.get("kuma_url");
    if (!base) return null;
    // When the helpdesk already has a ticket for it, tell Kuma "up". Otherwise Kuma would open a second ticket for the same problem.
    const bad = db.one(`SELECT COUNT(*) n FROM alerts WHERE resolved_at IS NULL AND severity='critical'${relay() ? " AND ticket=0" : ""}`)!.n > 0;
    try {
      const u = new URL(base);
      u.searchParams.set("status", bad ? "down" : "up");
      u.searchParams.set("msg", bad ? "Needs attention" : "OK");
      const res = await http(u, { redirect: "error", signal: limit() });
      return res.ok;
    } catch { return false; }
  }
  // The helpdesk. It takes Uptime Kuma's message format: "down" opens one ticket, "up" logs the fix and closes it.
  // Each kind of problem gets its own made-up monitor number, so it never mixes with a real Kuma monitor.
  function relay() {
    const nt = getNotify(db), secret = vault.get("relay_secret");
    return nt.relayUrl && secret ? { url: `${new URL(nt.relayUrl).origin}/api/hooks/kuma`, secret, client: nt.relayClient } : null;
  }
  async function post(body: unknown, code: string): Promise<boolean> {
    const r = relay()!;
    try {
      const res = await http(r.url, { method: "POST", redirect: "error", signal: limit(), headers: { "Content-Type": "application/json", Authorization: `Bearer ${r.secret}` }, body: JSON.stringify(body) });
      const j = (await res.json()) as { ok?: boolean };
      return log("relay", code, res.ok && j.ok === true);
    } catch { return log("relay", code, false); }
  }
  let syncing = false;
  // Goes by what the database says, so a ticket that couldn't be sent (internet down, helpdesk restarting) goes out on the next try.
  async function tickets() {
    const r = relay();
    if (!r || syncing) return;
    syncing = true;
    try {
      for (const a of db.all("SELECT * FROM alerts WHERE severity='critical' AND ((resolved_at IS NULL AND ticket=0) OR (resolved_at IS NOT NULL AND ticket=1)) ORDER BY id LIMIT 20")) {
        const info = CATALOG[a.code as Code], down = !a.resolved_at;
        if (!db.get("installId", "")) db.set("installId", randomUUID());
        const id = 900_000_000_000 + Number(BigInt("0x" + createHash("sha256").update(`${db.get("installId", "")}|${a.code}|${a.subject}`).digest("hex").slice(0, 15)) % 99_999_999_999n);
        const msg = down ? info.body : "Skyvault says this is fixed.";
        if (!(await post({ heartbeat: { status: down ? 0 : 1, msg }, monitor: { id, name: `Skyvault: ${info.title}`, tags: r.client ? [{ name: "client", value: r.client }] : [] }, msg }, a.code))) break;
        db.run("UPDATE alerts SET ticket=? WHERE id=?", down ? 1 : 2, a.id);
      }
    } finally { syncing = false; }
  }
  async function send(m: Message) {
    const [e, p, s] = await Promise.all([email(m), push(m), m.critical ? sms(m) : null]);
    return { email: e, push: p, sms: s };
  }

  return {
    heartbeat, send, mail, tickets,
    // One open alert per problem. It's sent once when it opens and once when it clears.
    raise(code: Code, subject: string) {
      const info = CATALOG[code];
      const r = db.run("INSERT OR IGNORE INTO alerts(code,subject,severity,opened_at) VALUES(?,?,?,?)", code, subject, info.severity, now());
      if (r.changes) void send({ title: info.title, body: info.body, critical: info.severity === "critical", code }).catch(() => {});
      if (r.changes) void tickets();
    },
    resolve(code: string, subject: string, quiet = false) {
      const r = db.run("UPDATE alerts SET resolved_at=? WHERE code=? AND subject=? AND resolved_at IS NULL", now(), code, subject);
      if (r.changes) void tickets();
      if (r.changes && !quiet) void send({ title: "All Clear", body: `Fixed: ${CATALOG[code as Code].title}.`, critical: false, code: `${code}_cleared`.slice(0, 40) }).catch(() => {});
    },
    goodNews(_drive: string) {
      if (getNotify(db).goodNews) void send({ title: "Backup Finished", body: "The latest backup finished with no problems.", critical: false, code: "backup_done" }).catch(() => {});
    },
    test: async () => {
      const m = { title: "Test Alert", body: "Alerts are working. No action needed.", critical: true, code: "test" };
      const r = await send(m);
      return { ...r, kuma: await heartbeat(), relay: relay() ? await post({ heartbeat: null, monitor: null, msg: "Skyvault test" }, "test") : null };
    },
    subscribe(actor: string, t: { endpoint: string; p256dh: string; auth: string }) {
      if (!allowedPushEndpoint(t.endpoint)) return false;
      const id = randomUUID();
      db.run("INSERT INTO push(id,sealed,actor) VALUES(?,?,?)", id, seal(vault.key, `push:${id}`, JSON.stringify(t)), actor);
      return true;
    },
  };
}
