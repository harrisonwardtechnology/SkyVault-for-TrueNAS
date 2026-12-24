import { createServer as createHttps } from "node:https";
import { createServer as createHttp } from "node:http";
import { createECDH, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.ts";
import { createVault, loadMasterKey } from "./seal.ts";
import { createAlerts } from "./alerts.ts";
import { createAuth } from "./auth.ts";
import { createEngine } from "./engine.ts";
import { createFiles } from "./files.ts";
import { createMfa } from "./mfa.ts";
import { watchAll } from "./watch.ts";
import { createApp, VERSION } from "./http.ts";
import { argv, start } from "./rclone.ts";

const env = process.env;
const data = env.DATA_DIR ?? "/data";
const say = (s: string) => console.log(s);
const db = openDb(join(data, "skyvault.db"));

if (process.argv[2] === "reset-owner") {
  // Forgot the password? Run this in the app's shell, then restart the app. A new setup code shows up in the log.
  db.set("reclaim", true);
  db.audit("console", "owner.reset");
  say("Done. Restart Skyvault, then use the new setup code from its log.");
  process.exit(0);
}

const vault = createVault(db, loadMasterKey(env.MASTER_KEY_FILE ?? join(data, "master.key")));
if (!db.get("vapidPublic", "")) {
  const k = createECDH("prime256v1"); k.generateKeys();
  vault.set("vapid_private", k.getPrivateKey().toString("base64url").padStart(43, "A"));
  db.set("vapidPublic", k.getPublicKey().toString("base64url"));
}
// GlitchTip gets the kind of fault and where in our code, never a message, path or name.
function report(e: unknown) {
  const err = e instanceof Error ? e : new Error("unknown");
  const at = /(\w+\.ts:\d+)/.exec(err.stack ?? "")?.[1] ?? "unknown";
  console.error(`fault ${err.name} at ${at}`);
  try {
    const u = new URL(env.GLITCHTIP_DSN ?? "");
    const id = randomUUID().replaceAll("-", "");
    const event = { event_id: id, level: "error", platform: "node", release: VERSION, exception: { values: [{ type: err.name, value: at }] } };
    void fetch(`${u.origin}/api${u.pathname}/envelope/`, { method: "POST", signal: AbortSignal.timeout(10_000), headers: { "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${u.username}` }, body: `${JSON.stringify({ event_id: id })}\n{"type":"event"}\n${JSON.stringify(event)}` }).catch(() => {});
  } catch {}
}
process.on("unhandledRejection", report);

const bin = env.APP_ENV === "test" && env.RCLONE_BIN ? env.RCLONE_BIN : "/usr/local/bin/rclone";
const alerts = createAlerts(db, vault);
const backup = env.BACKUP_DIR ?? "/backup";
const engine = createEngine(db, vault, alerts, bin, { backup, run: env.RUN_DIR ?? "/run/skyvault" }, Date.now, env.APP_ENV === "test" && env.SPEED_MS ? { settle: Number(env.SPEED_MS), measure: Number(env.SPEED_MS) } : undefined);
const mfa = createMfa(db, vault);
const auth = createAuth(db, mfa, say);
const files = createFiles(db, backup);
const umami = env.UMAMI_WEBSITE_ID && env.UMAMI_SCRIPT_URL && /^[\w-]+$/.test(env.UMAMI_WEBSITE_ID) && /^https:\/\/[\w./-]+$/.test(env.UMAMI_SCRIPT_URL) ? { src: env.UMAMI_SCRIPT_URL, id: env.UMAMI_WEBSITE_ID } : null;
const handle = createApp({ db, vault, alerts, auth, engine, mfa, files, backup, umami, onError: report, publicDir: fileURLToPath(new URL("../public", import.meta.url)) });

const tls = env.TLS_DIR ?? join(data, "tls");
// Your own trusted certificate wins, if you add one. It stops the browser warning and lets passkeys work.
const own = existsSync(join(tls, "own-cert.pem")) && existsSync(join(tls, "own-key.pem")) ? "own-" : "";
const lan = createHttps({ key: readFileSync(join(tls, `${own}key.pem`)), cert: readFileSync(join(tls, `${own}cert.pem`)), minVersion: "TLSv1.2" }, (q, s) => void handle(q, s, "lan"));
const tunnel = createHttp((q, s) => void handle(q, s, "tunnel"));
for (const s of [lan, tunnel]) { s.requestTimeout = 30_000; s.headersTimeout = 15_000; }
lan.listen(Number(env.LAN_PORT ?? 8443));
tunnel.listen(Number(env.TUNNEL_PORT ?? 8080));

let v = "";
await start(bin, argv.version(), { line: (l) => { v ||= l; } }).done;
say(`Skyvault ${VERSION} is up. Using ${/^rclone v[\w.+-]+$/.exec(v)?.[0] ?? "an unknown rclone"}.`);
if (auth.needsClaim()) auth.newCode();
engine.boot();
const beat = setInterval(() => void alerts.heartbeat(), 5 * 60_000);
void alerts.heartbeat();
const slow = setInterval(() => void watchAll(db, alerts, engine, backup).catch(report), 60_000);
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { clearInterval(beat); clearInterval(slow); engine.close(); lan.close(); tunnel.close(); setTimeout(() => process.exit(0), 1500); });
