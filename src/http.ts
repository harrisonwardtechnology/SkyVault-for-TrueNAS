import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Db, Row } from "./db.ts";
import type { Vault } from "./seal.ts";
import { CATALOG, type Alerts } from "./alerts.ts";
import type { Auth, Who } from "./auth.ts";
import type { Engine } from "./engine.ts";
import { shadePath } from "./rclone.ts";
import type { Files } from "./files.ts";
import type { Mfa } from "./mfa.ts";
import { coldCsv, coldFolders, coldTotals, coverage, type Months } from "./index.ts";
import { buildReport } from "./report.ts";
import { readSnapshots } from "./snapshots.ts";
import { keyDaysLeft, watchKey } from "./watch.ts";
import { Access, Drill, Notify, Plan, Report, getAccess, getDrill, getNotify, getPlan, getReport, nextMonthly, nextOn } from "./settings.ts";

export const VERSION = "2026.12.24";
type Ctx = { db: Db; vault: Vault; alerts: Alerts; auth: Auth; engine: Engine; mfa: Mfa; files: Files; backup: string; publicDir: string; umami?: { src: string; id: string } | null; onError?: (e: unknown) => void };
class Refuse extends Error { status: number; code: string; extra?: Row; constructor(status: number, code: string, extra?: Row) { super(code); this.status = status; this.code = code; this.extra = extra; } }

const page = z.coerce.number().int().min(1).max(100000).catch(1);
const secret = z.string().max(500).regex(/^[\x21-\x7e]*$/).optional();
const driveId = z.string().trim().regex(/^[A-Za-z0-9-]{8,64}$/);
const label = z.string().trim().min(1).max(60);
const folder = z.string().max(500).refine((f) => { try { shadePath(f); return true; } catch { return false; } });
const Bodies = {
  claim: z.object({ code: z.string().max(40), username: z.email().max(200), password: z.string().min(12).max(256) }).strict(),
  signin: z.object({ username: z.string().max(200), password: z.string().max(256) }).strict(),
  test: z.object({ apiKey: secret, driveId }).strict(),
  shade: z.object({ apiKey: secret, keyExpires: z.union([z.literal(""), z.iso.date()]).optional(), drives: z.array(z.object({ label, driveId }).strict()).min(1).max(20) }).strict(),
  drive: z.object({ enabled: z.boolean() }).strict(),
  trial: z.object({ drive: z.number().int(), folder }).strict(),
  run: z.object({ kind: z.enum(["copy", "check"]), drive: z.number().int().optional() }).strict(),
  cold: z.object({ months: z.union([z.literal(6), z.literal(12), z.literal(24)]), drive: z.number().int().optional(), at: z.string().max(4000).default(""), page: z.number().int().min(1).max(100000).default(1) }).strict(),
  speed: z.discriminatedUnion("mode", [z.object({ mode: z.literal("auto") }).strict(), z.object({ mode: z.literal("slow") }).strict(), z.object({ mode: z.literal("full") }).strict(), z.object({ mode: z.literal("fixed"), MBps: z.number().int().min(1).max(5000) }).strict()]),
  atOnce: z.object({ transfers: z.number().int().min(1).max(32) }).strict(),
  bill: z.object({ monthly: z.number().min(0).max(1_000_000) }).strict(),
  moved: z.object({ choice: z.enum(["move", "download"]) }).strict(),
  code: z.object({ code: z.string().max(40) }).strict(),
  maybeCode: z.object({ code: z.string().max(40).optional() }).strict(),
  second: z.object({ step: z.string().max(64), code: z.string().max(40) }).strict(),
  passkeyIn: z.object({ response: z.looseObject({ id: z.string().max(2000) }) }).strict(),
  passkeyNew: z.object({ name: z.string().trim().min(1).max(60), response: z.looseObject({ id: z.string().max(2000) }) }).strict(),
  list: z.object({ path: z.string().max(4000), page: z.number().int().min(1).max(100000) }).strict(),
  search: z.object({ path: z.string().max(4000), words: z.string().trim().min(2).max(200), page: z.number().int().min(1).max(10) }).strict(),
  file: z.object({ path: z.string().max(4000) }).strict(),
  pause: z.object({ paused: z.boolean() }).strict(),
  push: z.object({ endpoint: z.url().max(1000), p256dh: z.string().regex(/^[\w-]{87}$/), auth: z.string().regex(/^[\w-]{22}$/) }).strict(),
};
const NotifyBody = z.object({ settings: Notify, smtp2goKey: secret, twilioSecret: secret, relaySecret: z.union([z.literal(""), z.string().min(32).max(500).regex(/^[\x21-\x7e]*$/)]).optional(), kumaUrl: z.union([z.literal(""), z.url({ protocol: /^https?$/ }).max(500)]).optional() }).strict();

// These describe something that happened, so they stay open until a person says they looked.
const ONE_TIME = ["mass_change", "mass_gone", "snapshots_dropped"];

export function createApp(c: Ctx) {
  const { db, vault, alerts, auth, engine, mfa, files } = c;
  const slugFor = (name: string) => {
    const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "drive";
    let s = base;
    for (let i = 2; db.one("SELECT 1 FROM drives WHERE slug=?", s); i++) s = `${base}-${i}`;
    return s;
  };
  const drives = () => db.all("SELECT * FROM drives ORDER BY id").map((d) => ({
    id: d.id, label: d.label, driveId: d.drive_id, folder: `drives/${d.slug}`, enabled: !!d.enabled, held: engine.held(d.id), read: coverage(db, d.id), compare: d.size_only ? "Size" : "Size and Date",
    lastCopy: db.one("SELECT ended_at t FROM runs WHERE drive=? AND kind='copy' AND status='done' ORDER BY id DESC LIMIT 1", d.id)?.t ?? null,
    lastCheck: db.one("SELECT ended_at t, matched, missing, differ, gone, status FROM runs WHERE drive=? AND kind='check' AND status IN ('done','problems') ORDER BY id DESC LIMIT 1", d.id) ?? null,
  }));
  const runView = (r: Row) => ({ ...r, driveLabel: db.one("SELECT label FROM drives WHERE id=?", r.drive)?.label ?? "" });
  const alertView = (a: Row) => ({ id: a.id, severity: a.severity, subject: a.subject, oneTime: ONE_TIME.includes(a.code), title: CATALOG[a.code as keyof typeof CATALOG].title, body: CATALOG[a.code as keyof typeof CATALOG].body, openedAt: a.opened_at, resolvedAt: a.resolved_at, ackedAt: a.acked_at });

  async function status() {
    const open = db.all("SELECT * FROM alerts WHERE resolved_at IS NULL ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, id DESC LIMIT 15").map(alertView);
    const list = drives(), live = engine.live(), on = list.filter((d) => d.enabled);
    const state = !db.get("ready", false) ? "setup" : open.some((a) => a.severity === "critical") ? "danger" : db.get("paused", false) ? "paused" : live ? "running" : open.length ? "warning" : on.length && on.every((d) => d.lastCopy) ? "ok" : "waiting";
    return {
      state, alerts: open, drives: list, disk: await engine.disk(), paused: db.get("paused", false), nextCopy: db.get("nextCopy", 0), snapshots: await readSnapshots(c.backup, Date.now()), keyDays: keyDaysLeft(db.get("keyExpires", ""), Date.now()),
      live: live && { ...live, driveLabel: list.find((d) => d.id === live.drive)?.label ?? "" },
      speed: { ...engine.speed.view(), transfers: getPlan(db).transfers, percent: getPlan(db).autoPercent, auto: getPlan(db).autoSpeed },
      queued: db.one("SELECT COUNT(*) n FROM runs WHERE status='queued'")!.n, version: VERSION,
    };
  }
  const settings = () => ({
    plan: getPlan(db), notify: getNotify(db), access: getAccess(db), report: getReport(db), drill: getDrill(db), nextDrill: db.get("nextDrill", 0), nextReport: db.get("nextReport", 0), keyExpires: db.get("keyExpires", ""), mfa: { app: mfa.enrolled(), recoveryLeft: mfa.recoveryLeft(), passkeys: mfa.passkeys() }, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, vapidPublic: db.get("vapidPublic", ""),
    has: { shade: vault.has("shade_key"), email: vault.has("smtp2go_key"), sms: vault.has("twilio_secret"), kuma: vault.has("kuma_url"), relay: vault.has("relay_secret") },
  });

  const missing = (): never => { throw new Refuse(404, "not_found"); };
  const lanOnly = (who: Who) => { if (who.door !== "lan") throw new Refuse(409, "cloudflare_handles_mfa"); };
  type Handler = (a: { body: any; url: URL; who: Who; id: number; host: string }) => unknown | Promise<unknown>;
  type Route = { body?: z.ZodType; admin?: boolean; run: Handler };
  const routes: Record<string, Route> = {
    "GET /status": { run: status },
    "GET /settings": { admin: true, run: settings },
    "GET /runs": { run: ({ url }) => { const p = db.page("runs", page.parse(url.searchParams.get("page"))); return { ...p, items: p.items.map(runView) }; } },
    "GET /runs/:id": { run: ({ id }) => {
      const r = db.one("SELECT * FROM runs WHERE id=?", id);
      if (!r) throw new Refuse(404, "not_found");
      return { ...runView(r), problems: db.all("SELECT path, problem FROM run_files WHERE run=? ORDER BY id LIMIT 15", id) };
    } },
    "GET /alerts": { run: ({ url }) => { const p = db.page("alerts", page.parse(url.searchParams.get("page"))); return { ...p, items: p.items.map(alertView) }; } },
    "GET /audit": { admin: true, run: ({ url }) => db.page("audit", page.parse(url.searchParams.get("page"))) },
    "POST /shade/test": { admin: true, body: Bodies.test, run: ({ body }) => engine.testDrive(body.driveId, body.apiKey) },
    "PUT /shade": { admin: true, body: Bodies.shade, run: ({ body, who }) => {
      if (!body.apiKey && !vault.has("shade_key")) throw new Refuse(400, "key_needed");
      if (body.apiKey) { vault.set("shade_key", body.apiKey); for (const d of drives()) alerts.resolve("key_refused", d.label); }
      if (body.keyExpires !== undefined) { db.set("keyExpires", body.keyExpires); if (db.get("ready", false)) watchKey(db, alerts, Date.now()); }
      for (const d of body.drives) {
        const old = db.one("SELECT id FROM drives WHERE drive_id=?", d.driveId);
        if (!old) {
          const id = Number(db.run("INSERT INTO drives(label,slug,drive_id,created_at) VALUES(?,?,?,?)", d.label, slugFor(d.label), d.driveId, Date.now()).lastInsertRowid);
          if (db.get("ready", false)) engine.enqueue(id, "copy");
        } else if (!db.one("SELECT 1 FROM alerts WHERE resolved_at IS NULL")) db.run("UPDATE drives SET label=? WHERE id=?", d.label, old.id);
      }
      db.audit(who.actor, "shade.saved", `${body.drives.length} drives${body.apiKey ? ", new key" : ""}`);
      return { drives: drives() };
    } },
    "PATCH /drives/:id": { admin: true, body: Bodies.drive, run: ({ id, body, who }) => {
      if (!db.run("UPDATE drives SET enabled=? WHERE id=?", body.enabled ? 1 : 0, id).changes) throw new Refuse(404, "not_found");
      db.audit(who.actor, body.enabled ? "drive.on" : "drive.off", String(id));
      return { drives: drives() };
    } },
    "POST /drives/:id/moved": { admin: true, body: Bodies.moved, run: async ({ id, body, who }) => {
      if (!engine.held(id)) throw new Refuse(409, "nothing_held");
      engine.settleMove(id, body.choice); db.audit(who.actor, `moved.${body.choice}`, String(id)); return status();
    } },
    "PUT /report": { admin: true, body: Report, run: ({ body, who }) => { db.set("report", body); db.set("nextReport", nextOn(body.day, body.at, Date.now())); db.audit(who.actor, "report.saved"); return settings(); } },
    "POST /report/send": { admin: true, run: async ({ who }) => { const m = await buildReport(db, engine, c.backup, Date.now()); db.audit(who.actor, "report.sent"); return { email: await alerts.mail(m.subject, m.text, m.html, "report_now") }; } },
    "GET /drills": { admin: true, run: ({ url }) => { const p = db.page("drills", page.parse(url.searchParams.get("page"))); return { ...p, next: getDrill(db).on ? db.get("nextDrill", 0) : 0, running: !!db.one("SELECT 1 FROM runs WHERE kind='drill' AND status IN ('queued','running')"), items: p.items.map((d) => ({ id: d.id, at: d.at, ok: !!d.ok, bytes: d.bytes, ms: d.ms, driveLabel: db.one("SELECT label FROM drives WHERE id=?", d.drive)?.label ?? "", files: JSON.parse(d.detail) })) }; } },
    "POST /drills": { admin: true, run: ({ who }) => { if (!db.get("ready", false) || !engine.startDrill()) throw new Refuse(409, "drill_not_now"); db.audit(who.actor, "drill.requested"); return {}; } },
    "PUT /drill": { admin: true, body: Drill, run: ({ body, who }) => { db.set("drill", body); db.set("nextDrill", nextMonthly(body.day, getPlan(db).startAt, Date.now())); db.audit(who.actor, "drill.saved"); return settings(); } },
    "POST /cold": { admin: true, body: Bodies.cold, run: ({ body }) => {
      const t = coldTotals(db, Date.now()), rows = coldFolders(db, body.months as Months, Date.now(), body.drive, body.at), pages = Math.max(1, Math.ceil(rows.length / 15)), p = Math.min(body.page, pages);
      return { totals: t, bill: db.get("shadeBill", 0), page: p, pages, total: rows.length, items: rows.slice((p - 1) * 15, p * 15) };
    } },
    "POST /cold/csv": { admin: true, body: Bodies.cold, run: ({ body, who }) => { db.audit(who.actor, "cold.exported"); return { csv: coldCsv(coldFolders(db, body.months as Months, Date.now(), body.drive, body.at), body.months as Months) }; } },
    "PUT /cold/bill": { admin: true, body: Bodies.bill, run: ({ body, who }) => { db.set("shadeBill", body.monthly); db.audit(who.actor, "bill.saved"); return {}; } },
    "POST /files/list": { admin: true, body: Bodies.list, run: async ({ body }) => (await files.list(body.path, body.page)) ?? missing() },
    "POST /files/search": { admin: true, body: Bodies.search, run: async ({ body }) => (await files.search(body.path, body.words, body.page)) ?? missing() },
    "POST /files/older": { admin: true, body: Bodies.list, run: ({ body }) => files.older(body.path, body.page) },
    "POST /files/link": { admin: true, body: Bodies.file, run: async ({ body, who }) => ({ token: (await files.link(body.path, who.actor)) ?? missing() }) },
    "POST /mfa/start": { admin: true, body: Bodies.maybeCode, run: ({ body, who }) => {
      lanOnly(who);
      if (mfa.enrolled() && !mfa.check(body.code ?? "")) throw new Refuse(403, "wrong_code_app");
      return mfa.begin(who.actor);
    } },
    "POST /mfa/confirm": { admin: true, body: Bodies.code, run: ({ body, who }) => {
      lanOnly(who);
      const recovery = mfa.confirm(body.code);
      if (!recovery) throw new Refuse(400, "wrong_code_app");
      db.audit(who.actor, "mfa.app_added");
      return { recovery };
    } },
    "POST /passkeys/options": { admin: true, run: ({ who, host }) => { lanOnly(who); return mfa.addOptions(who.actor, host.split(":")[0]); } },
    "POST /passkeys": { admin: true, body: Bodies.passkeyNew, run: async ({ body, who, host }) => {
      lanOnly(who);
      if (!(await mfa.add(body.response, host.split(":")[0], `https://${host}`, body.name))) throw new Refuse(400, "passkey_refused");
      db.audit(who.actor, "mfa.passkey_added");
      return settings();
    } },
    "POST /passkeys/:id/remove": { admin: true, run: ({ id, who }) => { lanOnly(who); mfa.removePasskey(id); db.audit(who.actor, "mfa.passkey_removed", String(id)); return settings(); } },
    "GET /storage": { admin: true, run: async () => { const ready = engine.prepareTarget(); return { ready: ready === "ok", ...(await engine.disk()) }; } },
    "POST /trial": { admin: true, body: Bodies.trial, run: ({ body, who }) => {
      if (!db.one("SELECT 1 FROM drives WHERE id=?", body.drive)) throw new Refuse(404, "not_found");
      if (engine.prepareTarget() !== "ok") throw new Refuse(409, "storage_not_writable");
      db.set(`trial.${body.drive}`, body.folder.replace(/^\/+|\/+$/g, ""));
      db.audit(who.actor, "trial.started");
      return { run: engine.enqueue(body.drive, "trial") };
    } },
    "PUT /plan": { admin: true, body: Plan, run: ({ body, who }) => { db.set("plan", body); if (db.get("ready", false)) engine.schedule(); db.audit(who.actor, "plan.saved"); return settings(); } },
    "PUT /notify": { admin: true, body: NotifyBody, run: ({ body, who }) => {
      db.set("notify", body.settings);
      if (body.smtp2goKey !== undefined) vault.set("smtp2go_key", body.smtp2goKey);
      if (body.twilioSecret !== undefined) vault.set("twilio_secret", body.twilioSecret);
      if (body.relaySecret !== undefined) vault.set("relay_secret", body.relaySecret);
      if (body.kumaUrl !== undefined) vault.set("kuma_url", body.kumaUrl);
      db.audit(who.actor, "alerts.saved");
      return settings();
    } },
    "POST /notify/test": { admin: true, run: () => alerts.test() },
    "PUT /access": { admin: true, body: Access, run: ({ body, who }) => {
      if (!!body.teamDomain !== !!body.aud) throw new Refuse(400, "invalid", { fields: ["teamDomain", "aud"] });
      // Don't let somebody signed in through Cloudflare lock themselves out by mistake.
      if (who.door === "access" && !body.admins.includes(who.actor)) throw new Refuse(409, "would_lock_you_out");
      db.set("access", body); db.audit(who.actor, "access.saved"); return settings();
    } },
    "POST /finish": { admin: true, run: ({ who }) => {
      if (!vault.has("shade_key") || !drives().length) throw new Refuse(409, "shade_needed");
      if (engine.prepareTarget() !== "ok") throw new Refuse(409, "storage_not_writable");
      db.set("ready", true); engine.schedule();
      for (const d of drives()) if (d.enabled && !d.lastCopy) engine.enqueue(d.id, "copy");
      db.audit(who.actor, "backups.started");
      return status();
    } },
    "POST /runs": { admin: true, body: Bodies.run, run: ({ body, who }) => {
      const pick = drives().filter((d) => d.enabled && (body.drive === undefined || d.id === body.drive));
      if (!pick.length || !db.get("ready", false)) throw new Refuse(409, "nothing_to_run");
      for (const d of pick) engine.enqueue(d.id, body.kind);
      db.audit(who.actor, `${body.kind}.requested`); return status();
    } },
    "POST /runs/stop": { admin: true, run: ({ who }) => { const stopped = engine.stop(); if (stopped) db.audit(who.actor, "run.stopped"); return { stopped }; } },
    // Tuning a copy while it runs. The speed changes within seconds. A new number of files at once needs a quick restart.
    "PUT /speed": { admin: true, body: Bodies.speed, run: ({ body, who }) => { if (engine.live()?.kind !== "copy") throw new Refuse(409, "no_copy_running"); engine.speed.choose(body); void engine.speed.step(false); db.audit(who.actor, `speed.${body.mode}`, body.MBps ? `${body.MBps} MB per second` : ""); return status(); } },
    "POST /speed/test": { admin: true, run: ({ who }) => { if (engine.live()?.kind !== "copy" || !engine.speed.testNow()) throw new Refuse(409, "no_copy_running"); db.audit(who.actor, "speed.tested"); return status(); } },
    "PUT /speed/files": { admin: true, body: Bodies.atOnce, run: ({ body, who }) => { const old = getPlan(db); db.set("plan", { ...old, transfers: body.transfers }); if (old.transfers !== body.transfers && engine.live()?.kind === "copy") engine.stop("retune"); db.audit(who.actor, "speed.files", String(body.transfers)); return status(); } },
    "PUT /pause": { admin: true, body: Bodies.pause, run: ({ body, who }) => { db.set("paused", body.paused); if (body.paused) engine.stop(); db.audit(who.actor, body.paused ? "backups.paused" : "backups.resumed"); return status(); } },
    "POST /alerts/:id/ack": { admin: true, run: ({ id, who }) => { db.run("UPDATE alerts SET acked_at=? WHERE id=? AND acked_at IS NULL", Date.now(), id);
      const a = db.one("SELECT code, subject FROM alerts WHERE id=? AND resolved_at IS NULL", id);
      if (a && ONE_TIME.includes(a.code)) alerts.resolve(a.code, a.subject, true); db.audit(who.actor, "alert.acknowledged", String(id)); return {}; } },
    "POST /push": { body: Bodies.push, run: ({ body, who }) => { if (!alerts.subscribe(who.actor, body)) throw new Refuse(400, "push_service_not_allowed"); db.audit(who.actor, "push.on"); return {}; } },
  };

  const umamiOrigin = c.umami ? new URL(c.umami.src).origin : "";
  const csp = `default-src 'none'; script-src 'self'${umamiOrigin ? " " + umamiOrigin : ""}; style-src 'self'; img-src 'self'; connect-src 'self'${umamiOrigin ? " " + umamiOrigin : ""}; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
  const FILES: Record<string, string> = {
    "/app.js": "text/javascript", "/ui.js": "text/javascript", "/app.css": "text/css", "/icon.svg": "image/svg+xml", "/qrcode.js": "text/javascript", "/icon-192.png": "image/png", "/icon-512.png": "image/png",
    "/apple-touch-icon.png": "image/png", "/sw.js": "text/javascript", "/offline.html": "text/html; charset=utf-8", "/manifest.webmanifest": "application/manifest+json",
  };
  const cookieOf = (req: IncomingMessage) => /(?:^|;\s*)__Host-skyvault=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];

  async function readBody(req: IncomingMessage): Promise<unknown> {
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new Refuse(415, "json_only");
    const parts: Buffer[] = []; let size = 0;
    for await (const p of req) { size += p.length; if (size > 64 * 1024) throw new Refuse(413, "too_large"); parts.push(p); }
    try { return JSON.parse(Buffer.concat(parts).toString("utf8") || "{}"); } catch { throw new Refuse(400, "invalid"); }
  }
  const parse = (s: z.ZodType, v: unknown): any => {
    const r = s.safeParse(v);
    if (!r.success) throw new Refuse(400, "invalid", { fields: [...new Set(r.error.issues.map((i) => i.path.filter((x) => typeof x === "string").at(-1) ?? "body"))] });
    return r.data;
  };

  return async function handle(req: IncomingMessage, res: ServerResponse, door: "lan" | "tunnel") {
    const json = (code: number, body: unknown, headers: Record<string, string> = {}) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }); res.end(JSON.stringify(body)); };
    for (const [k, v] of Object.entries({
      "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex, nofollow",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()", "Cross-Origin-Opener-Policy": "same-origin", ...(door === "tunnel" ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
    })) res.setHeader(k, v);
    try {
      const url = new URL(req.url ?? "/", "http://skyvault");
      const method = req.method ?? "GET", path = url.pathname;
      // Health says only up or down. Nothing about the backups.
      if (path === "/api/health" && method === "GET") { db.one("SELECT 1"); return json(200, { ok: true }); }
      if (path === "/robots.txt") { res.writeHead(200, { "Content-Type": "text/plain" }); return void res.end("User-agent: *\nDisallow: /\n"); }

      const who = door === "lan" ? auth.fromCookie(cookieOf(req)) : await auth.fromAccess(new Headers(Object.entries(req.headers).filter((e): e is [string, string] => typeof e[1] === "string")));
      if (door === "tunnel" && !who) return json(403, { error: { code: "sign_in_with_cloudflare" } });

      if (!path.startsWith("/api/")) {
        if (method !== "GET") throw new Refuse(405, "method");
        if (path === "/.well-known/change-password") { res.writeHead(302, { Location: "/#/settings" }); return void res.end(); }
        const type = FILES[path];
        if (!type && path !== "/") throw new Refuse(404, "not_found");
        let body: Buffer | string = readFileSync(join(c.publicDir, type ? path : "index.html"));
        if (!type && c.umami) body = body.toString("utf8").replace("</head>", `<script defer src="${c.umami.src}" data-website-id="${c.umami.id}" data-auto-track="true" data-exclude-hash="true"></script></head>`);
        res.writeHead(200, { "Content-Type": type ?? "text/html; charset=utf-8", "Cache-Control": "no-cache" });
        return void res.end(body);
      }
      if (!path.startsWith("/api/v1/")) throw new Refuse(404, "not_found");
      const p = path.slice(7);
      if (method !== "GET") {
        let origin = ""; try { origin = new URL(req.headers.origin ?? "").host; } catch {}
        if (!origin || origin !== req.headers.host) throw new Refuse(403, "wrong_origin");
      }
      const host = req.headers.host ?? "";
      const cookie = (t: string, age: number) => ({ "Set-Cookie": `__Host-skyvault=${t}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}` });
      if (p === "/me" && method === "GET") return json(200, { signedIn: !!who, needsClaim: door === "lan" && auth.needsClaim(), ready: db.get("ready", false), needsMfa: who?.door === "lan" && !mfa.enrolled(), who, version: VERSION });
      if (door === "lan" && method === "POST" && p === "/claim") {
        const b = parse(Bodies.claim, await readBody(req)), t = auth.claim(b.code, b.username, b.password);
        if (!t) throw new Refuse(403, "wrong_code");
        return json(200, {}, cookie(t, 43200));
      }
      if (door === "lan" && method === "POST" && p === "/signin") {
        const b = parse(Bodies.signin, await readBody(req)), r = auth.signIn(b.username, b.password);
        if (!r) throw new Refuse(401, "wrong_sign_in");
        if ("wait" in r) throw new Refuse(429, "wait", { seconds: r.wait });
        if ("step" in r) return json(200, { step: r.step });
        return json(200, {}, cookie(r.token, 43200));
      }
      if (door === "lan" && method === "POST" && p === "/signin/code") {
        const b = parse(Bodies.second, await readBody(req)), r = auth.secondStep(b.step, b.code);
        if (!r) throw new Refuse(401, "wrong_code_app");
        if ("wait" in r) throw new Refuse(429, "wait", { seconds: r.wait });
        return json(200, {}, cookie(r.token, 43200));
      }
      if (door === "lan" && method === "POST" && p === "/signin/passkey/options") return json(200, await mfa.signInOptions(host.split(":")[0]));
      if (door === "lan" && method === "POST" && p === "/signin/passkey") {
        const b = parse(Bodies.passkeyIn, await readBody(req)), t = await auth.passkey(b.response, host.split(":")[0], `https://${host}`);
        if (!t) throw new Refuse(401, "passkey_refused");
        return json(200, {}, cookie(t, 43200));
      }
      if (!who) throw new Refuse(401, "sign_in");
      if (p === "/signout" && method === "POST") { const t = cookieOf(req); if (t) auth.signOut(t); return json(200, {}, cookie("", 0)); }

      // Until the authenticator is set up, the office door opens nothing else.
      if (who.door === "lan" && !mfa.enrolled() && !p.startsWith("/mfa/")) throw new Refuse(403, "mfa_needed");
      if (method === "GET" && p.startsWith("/files/get/")) {
        if (who.role !== "admin") throw new Refuse(403, "admins_only");
        if (!(await files.send(p.slice(11), who.actor, req, res))) throw new Refuse(404, "link_ended");
        return;
      }

      const m = /^(\/\w+)\/(\d{1,12})(\/\w+)?$/.exec(p);
      const route = routes[`${method} ${m ? `${m[1]}/:id${m[3] ?? ""}` : p}`];
      if (!route) throw new Refuse(404, "not_found");
      if (route.admin && who.role !== "admin") throw new Refuse(403, "admins_only");
      const body = route.body ? parse(route.body, await readBody(req)) : undefined;
      return json(200, await route.run({ body, url, who, host, id: m ? Number(m[2]) : 0 }));
    } catch (e) {
      if (res.headersSent) return void res.end();
      if (e instanceof Refuse) return json(e.status, { error: { code: e.code, ...e.extra } });
      c.onError?.(e);
      return json(500, { error: { code: "server" } });
    }
  };
}
