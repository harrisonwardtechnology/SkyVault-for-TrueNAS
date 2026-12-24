#!/usr/bin/env node
// A stand-in for rclone, for tests only. "Shade" is a folder: $FAKE_SHADE/<drive id>/. It speaks rclone's JSON log format.
// It does NOT prove anything about the real Shade. The setup wizard's test copy does that on the real machine.
import http from "node:http"; import fs from "node:fs"; import path from "node:path";
const a = process.argv.slice(2), opt = (n) => { const i = a.indexOf(n); return i < 0 ? null : a[i + 1]; }, root = process.env.FAKE_SHADE;
if (a[0] === "version") { console.log("rclone v0.0.0-fake"); process.exit(0); }
fs.appendFileSync(path.join(root, "calls.log"), JSON.stringify(a) + "\n");
const conf = Object.fromEntries(fs.readFileSync(opt("--config"), "utf8").split("\n").filter((l) => l.includes(" = ")).map((l) => l.split(" = ")));
const err = (msg, object) => console.error(JSON.stringify({ level: "error", msg, object }));
const mode = fs.existsSync(path.join(root, "mode")) ? fs.readFileSync(path.join(root, "mode"), "utf8").trim() : "";
if (conf.api_key !== "good-key-123") { err("HTTP error 401 Unauthorized: secret-token-abc"); process.exit(1); }
const drive = path.join(root, conf.drive_id);
if (!fs.existsSync(drive)) { err("directory not found"); process.exit(3); }
const src = path.join(drive, a[1].slice("shade:".length));
const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(d, path.join(e.parentPath, e.name))).sort() : [];
if (a[0] === "lsf" && a.includes("-R")) {
  if (mode === "network") { err("dial tcp: no such host"); process.exit(1); }
  const two = (n) => String(n).padStart(2, "0");
  for (const f of walk(src)) { const s = fs.statSync(path.join(src, f)), d = new Date(s.mtimeMs); console.log(`${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())};${s.size};${f}`); }
  process.exit(0);
}
if (a[0] === "lsf") { for (const e of fs.readdirSync(src, { withFileTypes: true })) if (e.isDirectory()) console.log(e.name + "/"); process.exit(0); }
const stats = { bytes: 0, totalBytes: 0, speed: 0, eta: null, transfers: 0, totalTransfers: 0, checks: 0, errors: 0 };
const say = () => console.error(JSON.stringify({ level: "notice", msg: "stats", stats }));
const dst = a[2];
if (a[0] === "copy") {
  if (a.includes("--rc")) {
    if (mode === "norc") { err("failed to start remote control"); process.exit(1); }
    const sock = opt("--rc-addr").replace("unix://", ""), auth = "Basic " + Buffer.from(`${process.env.RCLONE_RC_USER}:${process.env.RCLONE_RC_PASS}`).toString("base64");
    let limit = Infinity, last = Date.now(); const line = 250e6, move = () => { stats.bytes += ((Date.now() - last) / 1000) * Math.min(limit, line); last = Date.now(); };
    const srv = http.createServer((q, s) => { let t = ""; q.on("data", (c) => (t += c)); q.on("end", () => {
      if (q.headers.authorization !== auth) { s.writeHead(403); return s.end("{}"); }
      move(); const b = JSON.parse(t || "{}"); fs.appendFileSync(path.join(root, "rc.log"), `${q.url} ${b.rate ?? ""}\n`);
      if (q.url === "/core/bwlimit") limit = b.rate === "off" ? Infinity : parseFloat(b.rate) * 1024;
      s.end(JSON.stringify(q.url === "/core/stats" ? stats : { rate: b.rate }));
    }); }).listen(sock);
    if (mode === "paced") {
      stats.totalBytes = 10e12; stats.totalTransfers = 4000; stats.transfers = 12; stats.bytes = 3.1e12;
      while (fs.readFileSync(path.join(root, "mode"), "utf8").trim() === "paced") { move(); stats.speed = Math.min(limit, line); stats.eta = (stats.totalBytes - stats.bytes) / stats.speed; say(); await new Promise((r) => setTimeout(r, 60)); }
      stats.bytes = 0; stats.transfers = 0;
    }
    srv.close(); srv.closeAllConnections();
  }
  if (mode === "network") { err("dial tcp: no such host"); process.exit(1); }
  const listed = opt("--files-from-raw") ? fs.readFileSync(opt("--files-from-raw"), "utf8").trim().split("\n") : walk(src);
  const todo = listed.filter((f) => { const s = fs.statSync(path.join(src, f)), t = path.join(dst, f); if (!fs.existsSync(t)) return true; const d = fs.statSync(t); return d.size !== s.size || (!a.includes("--size-only") && (mode === "baddates" || Math.abs(d.mtimeMs - s.mtimeMs) > 2000)); });
  stats.totalTransfers = todo.length; stats.totalBytes = todo.reduce((n, f) => n + fs.statSync(path.join(src, f)).size, 0);
  for (const f of todo) {
    if (mode === "slow") { stats.speed = 131_000_000; stats.eta = 211_000; say(); await new Promise((r) => setTimeout(r, 1500)); }
    const from = path.join(src, f), to = path.join(dst, f), s = fs.statSync(from);
    if (fs.existsSync(to)) { const old = path.join(opt("--backup-dir"), f); fs.mkdirSync(path.dirname(old), { recursive: true }); fs.renameSync(to, old); }
    fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); fs.utimesSync(to, s.atime, s.mtime);
    stats.bytes += s.size; stats.transfers++;
  }
  say(); process.exit(0);
}
if (a[0] === "check") {
  let S = walk(src), D = walk(dst), bad = 0;
  if (opt("--files-from-raw")) S = fs.readFileSync(opt("--files-from-raw"), "utf8").trim().split("\n");
  for (const f of S) { const p = path.join(src, f), q = path.join(dst, f); let m = "=";
    if (!fs.existsSync(q)) m = "+"; else if (a.includes("--download") ? !fs.readFileSync(p).equals(fs.readFileSync(q)) : fs.statSync(p).size !== fs.statSync(q).size) m = "*";
    if (m !== "=") bad++; stats.checks++; console.log(`${m} ${f}`); }
  if (!a.includes("--one-way")) for (const f of D) if (!S.includes(f)) { bad++; console.log(`- ${f}`); }
  if (bad) err(`${bad} differences found`); say(); process.exit(bad ? 1 : 0);
}
process.exit(2);
