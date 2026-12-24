// Runs the real TrueNAS app against the stand-in rclone, walks the whole setup wizard in a browser, and takes the README screenshots.
// Made-up data only. Usage: npm run screenshots
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { chromium } from "playwright-core";
import { totpAt } from "../src/mfa.ts";
import { openDb } from "../src/db.ts";
import { buildReport } from "../src/report.ts";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sky-shots-")), out = path.resolve("docs/screenshots"), id = "11111111-2222-3333-4444-555555555555";
for (const d of ["data/tls", "backup", "run", `shade/${id}/Finished Projects`, `shade/${id}/Test Folder`]) fs.mkdirSync(path.join(dir, d), { recursive: true });
fs.mkdirSync(out, { recursive: true });
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=skyvault", "-keyout", `${dir}/data/tls/key.pem`, "-out", `${dir}/data/tls/cert.pem`], { stdio: "ignore" });
for (let i = 0; i < 6; i++) fs.writeFileSync(`${dir}/shade/${id}/Test Folder/clip-${i}.mov`, Buffer.alloc(9_000_000, i));
for (let i = 0; i < 14; i++) fs.writeFileSync(`${dir}/shade/${id}/Finished Projects/final-${i}.mov`, Buffer.alloc(6_000_000, i));
const old = (file, months) => { const d = new Date(); d.setMonth(d.getMonth() - months); fs.utimesSync(file, d, d); };
["2023 Documentary", "2024 Brand Films", "2025 Interviews", "2026 Spring Launch"].forEach((f, n) => { fs.mkdirSync(`${dir}/shade/${id}/${f}/Raw`, { recursive: true }); for (let i = 0; i < 6 - n; i++) { const p = `${dir}/shade/${id}/${f}/Raw/take-${i}.mov`; fs.writeFileSync(p, Buffer.alloc(12_000_000 - n * 2_000_000, i + n * 9)); old(p, [38, 25, 14, 4][n]); } });
let log = "";
const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], { env: { ...process.env, APP_ENV: "test", RCLONE_BIN: path.resolve("tests/fake-rclone.mjs"), FAKE_SHADE: `${dir}/shade`, DATA_DIR: `${dir}/data`, BACKUP_DIR: `${dir}/backup`, RUN_DIR: `${dir}/run`, LAN_PORT: "18443", TUNNEL_PORT: "18080", TZ: "America/Chicago", SPEED_MS: "400" } });
app.stdout.on("data", (d) => (log += d)); app.stderr.on("data", (d) => (log += d));
const until = async (f, what) => { for (let i = 0; i < 200; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 200)); } throw new Error("timed out: " + what + "\n" + log); };
// The page only takes whole gigabytes, so the demo lowers the limit in the database.
import { DatabaseSync } from "node:sqlite";
const holdLimit = async (gb = 0.01) => { const q = new DatabaseSync(`${dir}/data/skyvault.db`); q.exec("PRAGMA busy_timeout=5000"); const v = JSON.parse(q.prepare("SELECT value FROM settings WHERE key='plan'").get().value); q.prepare("UPDATE settings SET value=? WHERE key='plan'").run(JSON.stringify({ ...v, movedHoldGB: gb })); q.close(); };
let browser;
try {
  await until(() => /code:/.test(log), "start");
  const code = /code:\s+(\S+)/.exec(log)[1];
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/google-chrome" });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1180, height: 800 }, deviceScaleFactor: 1.5 });
  const p = await ctx.newPage(), faults = [];
  p.on("pageerror", (e) => faults.push(e.message)); p.on("console", (m) => { if (m.type() === "error" && !/certificate|401|service|fetching the script/i.test(m.text())) faults.push(m.text()); });
  const shot = (n) => p.screenshot({ path: `${out}/${n}.png`, fullPage: true });
  await p.goto("https://127.0.0.1:18443/");
  await p.getByLabel("Setup Code").fill(code); await p.getByLabel("Email").fill("owner@example.com"); await p.getByLabel("Password").fill("a long test password"); await shot("setup-1-owner");
  await p.getByRole("button", { name: "Create Owner" }).click();
  await p.getByText("Add Your Authenticator").waitFor(); await p.locator("svg.qr").waitFor(); await shot("setup-2-authenticator");
  const secret = (await p.locator("span.path").textContent()).replace(/\s/g, ""), code2 = (n = 0) => totpAt(secret, Math.floor(Date.now() / 30_000) + n);
  await p.getByLabel("Code From the App").fill(code2(-1)); await p.getByRole("button", { name: "Turn On" }).click(); await p.getByText("Save These Recovery Codes").waitFor(); await p.getByRole("button", { name: "I Saved Them" }).click();
  await p.getByLabel("Shade API Key").fill("wrong-key-999"); await p.getByLabel("Key Ends On").fill("2027-06-30"); await p.getByLabel("Drive Name").fill("Main Footage"); await p.getByLabel("Shade Drive ID").fill(id); await shot("setup-3-shade");
  await p.getByRole("button", { name: "Test and Save" }).click(); await p.getByText("Shade didn't accept the API key.").waitFor();
  await p.getByLabel("Shade API Key").fill("good-key-123"); await p.getByRole("button", { name: "Test and Save" }).click();
  await p.getByText("The dataset is ready.").waitFor(); await p.getByRole("button", { name: "Next" }).click();
  await p.getByRole("combobox", { name: "Folder" }).selectOption("Test Folder"); await p.getByRole("button", { name: "Run the Test" }).click(); await p.getByText("It works.").waitFor({ timeout: 40000 }); await shot("setup-5-test");
  await p.getByRole("button", { name: "Continue", exact: true }).click(); await p.getByLabel("Nightly Backup Time").waitFor(); await shot("setup-6-schedule");
  await p.getByRole("button", { name: "Save and Continue" }).click(); await p.getByText("Email (SMTP2GO)").waitFor(); await shot("setup-7-alerts");
  await p.getByRole("button", { name: "Save and Continue" }).click(); await p.getByText("Ready to Start").waitFor(); await shot("setup-8-start");
  fs.writeFileSync(`${dir}/shade/mode`, "slow");
  await p.getByRole("button", { name: "Start Backing Up" }).click(); await p.getByText(/per second/).waitFor({ timeout: 20000 }); await p.waitForTimeout(6500); await p.reload(); await p.getByText(/per second/).waitFor(); await shot("overview-running");
  const phone = await ctx.newPage(); await phone.setViewportSize({ width: 390, height: 844 }); await phone.emulateMedia({ colorScheme: "dark" }); await phone.goto("https://127.0.0.1:18443/"); await phone.getByText(/per second/).waitFor(); await phone.screenshot({ path: `${out}/overview-phone-dark.png` });
  if (await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth)) faults.push("phone page scrolls sideways");
  // Tune the speed while it runs.
  await p.getByRole("button", { name: "Stop This Run" }).click(); await p.getByRole("button", { name: "Back Up Now" }).waitFor(); fs.writeFileSync(`${dir}/shade/mode`, "paced"); await p.getByRole("button", { name: "Back Up Now" }).click();
  await p.getByRole("button", { name: "Test Speed Now" }).waitFor({ timeout: 30000 });
  for (let i = 1; i <= 3; i++) { await p.getByRole("button", { name: "Test Speed Now" }).click(); await until(async () => (await (await p.request.get("https://127.0.0.1:18443/api/v1/status")).json()).speed.history.length >= i, "speed test"); await p.reload(); await p.getByRole("button", { name: "Test Speed Now" }).waitFor(); }
  await p.getByRole("button", { name: "Slow", exact: true }).click(); await until(async () => { await p.reload(); await p.getByText("Limit Right Now").waitFor(); return p.getByText("It goes back to Auto").count(); }, "slow"); await p.waitForTimeout(4500); await shot("speed");
  await phone.reload(); await phone.getByText("Limit Right Now").waitFor(); if (await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth)) faults.push("speed card scrolls sideways on a phone");
  await p.getByRole("spinbutton", { name: "Files at Once" }).fill("16"); await p.waitForTimeout(5000); if ((await p.getByRole("spinbutton", { name: "Files at Once" }).inputValue()) !== "16") faults.push("the page redrew while typing");
  fs.writeFileSync(`${dir}/shade/mode`, "");
  await until(async () => { await p.goto("https://127.0.0.1:18443/#/history"); await p.reload(); await p.getByRole("heading", { name: "History" }).waitFor(); return (await p.getByRole("link", { name: "Deep Check" }).count()) && !(await p.getByText("Running", { exact: true }).count()) && !(await p.getByText("Waiting", { exact: true }).count()); }, "checks");
  await shot("history"); await p.goto("https://127.0.0.1:18443/#/"); await p.getByText("Your Footage Is Backed Up").waitFor(); await shot("overview-ok");
  // Older versions, snapshots and a renamed folder, for the Restore page and the Rename Guard.
  fs.mkdirSync(`${dir}/backup/.zfs/snapshot`, { recursive: true });
  for (let i = 0; i < 9; i++) { const d = new Date(Date.now() - i * 864e5); fs.mkdirSync(`${dir}/backup/.zfs/snapshot/auto-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}_00-00`); }
  fs.writeFileSync(`${dir}/shade/${id}/Test Folder/clip-1.mov`, Buffer.alloc(9_500_000, 7));
  fs.renameSync(`${dir}/shade/${id}/Finished Projects`, `${dir}/shade/${id}/2026 Finished Projects`);
  await p.goto("https://127.0.0.1:18443/#/settings"); await p.getByLabel(/Ask Before Copying/).waitFor();
  await holdLimit(); await p.goto("https://127.0.0.1:18443/#/"); await p.getByRole("button", { name: "Back Up Now" }).click(); await p.getByRole("button", { name: "Move My Copy to Match" }).waitFor({ timeout: 40000 }); await p.waitForTimeout(500); await shot("moved");
  await p.getByRole("button", { name: "Move My Copy to Match" }).click(); await until(() => fs.existsSync(`${dir}/backup/drives/main-footage/2026 Finished Projects/final-3.mov`) && !fs.existsSync(`${dir}/backup/drives/main-footage/Finished Projects/final-3.mov`), "move");
  await p.goto("https://127.0.0.1:18443/#/restore"); await p.getByLabel("Search").fill("clip"); await p.getByRole("button", { name: "Search Here" }).click(); await p.getByText("clip-1.mov", { exact: true }).waitFor(); await shot("restore");
  const row = p.locator("li", { hasText: "clip-1.mov" }), dl = p.waitForEvent("download"); await row.getByRole("button", { name: "Download" }).click(); const got = await dl; if (fs.statSync(await got.path()).size !== 9_500_000 || got.suggestedFilename() !== "clip-1.mov") faults.push("download is wrong");
  await row.getByRole("button", { name: "Older Versions" }).click(); await p.getByText(/Older versions of clip-1.mov/).waitFor(); await p.getByRole("button", { name: "Download" }).waitFor(); await shot("restore-older");
  await holdLimit(100);
  await p.goto("https://127.0.0.1:18443/#/restore"); await p.reload(); await p.getByRole("button", { name: "Run a Drill Now" }).click(); await p.getByText("The drill is on its way").waitFor();
  await until(async () => { await p.reload(); await p.getByText("Last Drill", { exact: true }).waitFor(); return (await p.getByText("Passed", { exact: true }).count()) > 0; }, "drill");
  await p.getByText("Files in the Last Drill").click(); await p.waitForTimeout(300); await shot("restore-drill"); if (fs.readdirSync(`${dir}/backup/drill`).length) faults.push("drill left files behind");
  await p.goto("https://127.0.0.1:18443/#/cold"); await p.getByLabel(/Storage Cost per Month/).fill("100"); await p.getByRole("button", { name: "Save", exact: true }).click(); await p.getByText(/a month/).first().waitFor(); await shot("cold");
  const csv = p.waitForEvent("download"); await p.getByRole("button", { name: "Save as a Spreadsheet" }).click(); if (!fs.readFileSync(await (await csv).path(), "utf8").includes("2023 Documentary")) faults.push("spreadsheet is wrong");
  await p.getByRole("button", { name: "2023 Documentary" }).click(); await p.getByRole("button", { name: "All Drives" }).waitFor(); await p.getByText("Raw", { exact: true }).waitFor();
  await phone.goto("https://127.0.0.1:18443/#/cold"); await phone.reload(); await phone.getByText("Folders Unchanged").waitFor(); await phone.screenshot({ path: `${out}/cold-phone-dark.png`, fullPage: true }); if (await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth)) faults.push("cold page scrolls sideways on a phone");
  // Sign out, then back in with the second step.
  await p.getByRole("button", { name: "Sign Out" }).click(); await p.getByLabel("Email").fill("owner@example.com"); await p.getByLabel("Password").fill("a long test password"); await p.getByRole("button", { name: "Sign In" }).click();
  await p.getByLabel("Authenticator Code").waitFor(); await shot("sign-in-code"); await p.getByLabel("Authenticator Code").fill(code2(1)); await p.getByRole("button", { name: "Continue" }).click(); await p.getByRole("link", { name: "Restore" }).waitFor();
  for (const n of ["drives", "alerts", "settings", "help"]) { await p.goto(`https://127.0.0.1:18443/#/${n}`); await p.locator("h1").first().waitFor(); await p.waitForTimeout(400); await shot(n); }
  // The weekly report, made by the app's own code from this run. Storage numbers are made up.
  const rdb = openDb(`${dir}/data/skyvault.db`), report = await buildReport(rdb, { disk: async () => ({ ok: true, used: 6.2e12, free: 13.8e12, total: 20e12, percent: 31 }) }, `${dir}/backup`, Date.now());
  const rp = await ctx.newPage(); await rp.setViewportSize({ width: 660, height: 400 }); await rp.setContent(report.html); await rp.screenshot({ path: `${out}/weekly-report.png`, fullPage: true }); await rp.close();
  const files = fs.readdirSync(`${dir}/backup/drives/main-footage`, { recursive: true }).filter((f) => f.endsWith(".mov")).length;
  if (files !== 38) faults.push(`expected 38 files, found ${files}`);
  if (/good-key-123|Main Footage|\.mov/.test(log)) faults.push("the log holds a name or key");
  if (faults.length) throw new Error(faults.join("\n"));
  console.log("Walked the whole setup. 38 files backed up, no page faults, clean log.");
} finally { await browser?.close(); app.kill(); await new Promise((r) => setTimeout(r, 1800)); fs.rmSync(dir, { recursive: true, force: true }); }
