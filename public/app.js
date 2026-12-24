import qrcode from "/qrcode.js";
import { api, count, h, icon, meter, ring, size, span, when, REASON, s as svg } from "/ui.js";

const root = document.getElementById("app");
let me = null, timer = 0;
const STATUS = { queued: "Waiting", running: "Running", done: "Done", failed: "Failed", stopped: "Stopped", problems: "Needs Review", interrupted: "Picked Up Again" };
const TONE = { done: "ok", failed: "danger", problems: "danger", stopped: "warn", interrupted: "", queued: "", running: "warn" };
const KIND = { trial: "Test Copy", copy: "Backup", move: "Move to Match", check: "Check", deep: "Deep Check", drill: "Restore Drill" };
const pill = (text, tone = "") => h("span", { class: `pill ${tone}` }, text);
const field = (label, input, hint) => { const id = input.id || (input.id = "f" + Math.random().toString(36).slice(2)); return h("div", {}, h("label", { for: id }, label), input, hint && h("p", { class: "hint" }, hint)); };
const check = (text, on, extra = {}) => { const box = h("input", { type: "checkbox", checked: on, ...extra }); return { el: h("label", { class: "check" }, box, text), box }; };
const lines = (v) => v.split(/[\s,;]+/).filter(Boolean);

function shell(view, ...body) {
  const nav = me?.ready && me.signedIn ? h("nav", { class: "nav", "aria-label": "Main" }, [["", "Overview"], ["drives", "Drives"], ["history", "History"], ["alerts", "Alerts"], ...(me.who.role === "admin" ? [["restore", "Restore"], ["cold", "Cold Footage"], ["settings", "Settings"]] : []), ["help", "Help"]].map(([p, t]) => h("a", { href: `#/${p}`, "aria-current": view === p ? "page" : undefined }, t))) : null;
  const out = me?.signedIn && me.who.door === "lan" ? h("button", { class: "btn", onclick: async () => { await api("POST", "/signout"); location.reload(); } }, "Sign Out") : null;
  root.replaceChildren(
    h("header", { class: "bar" }, h("a", { class: "brand", href: "#/" }, icon("shield"), "Skyvault"), nav, out),
    h("main", {}, ...body),
    h("footer", { class: "foot" }, h("a", { href: "https://harrisonward.com", rel: "noopener noreferrer", target: "_blank" }, "Built by Harrison Ward Technology"), h("span", {}, `v${me?.version ?? ""}`)));
}
// A form that shows its own problems, turns its button off while it works, and works with password managers.
function form(buttonText, onSubmit, ...kids) {
  const note = h("div", { role: "status", "aria-live": "polite" }), button = h("button", { class: "btn primary", type: "submit" }, buttonText);
  const f = h("form", { onsubmit: async (e) => {
    e.preventDefault(); button.disabled = true; note.replaceChildren();
    try { const msg = await onSubmit(); if (msg) note.replaceChildren(h("p", { class: "note good" }, msg)); } catch (x) { note.replaceChildren(h("p", { class: "note bad" }, x.message)); }
    button.disabled = false;
  } }, ...kids, note, h("div", { class: "row" }, button));
  return f;
}

// ---------- Setup ----------
const steps = (n) => h("ol", { class: "steps", "aria-label": `Step ${n} of 8` }, Array.from({ length: 8 }, (_, i) => h("li", { class: i < n ? "done" : "" })));
function claim() {
  const code = h("input", { name: "code", autocomplete: "one-time-code", required: true, placeholder: "ABCD-EFGH-JKLM", autocapitalize: "characters" });
  const user = h("input", { name: "username", type: "email", autocomplete: "username", required: true });
  const pw = h("input", { name: "new-password", type: "password", autocomplete: "new-password", minlength: 12, maxlength: 256, required: true });
  shell("", steps(1), h("section", { class: "card" }, h("h1", {}, "Let's Set Up Skyvault"), h("p", { class: "muted" }, "First, make the owner account. The setup code is in the app's log, in TrueNAS under Apps > skyvault > Logs."),
    form("Create Owner", async () => { await api("POST", "/claim", { code: code.value, username: user.value.trim(), password: pw.value }); location.hash = "#/setup/3"; await boot(); },
      field("Setup Code", code), field("Email", user), field("Password", pw, "At least 12 characters. Let your password manager make one."))));
}
const passkeysWork = () => !!window.PublicKeyCredential?.parseRequestOptionsFromJSON && !/^[\d.]+$|:/.test(location.hostname);
async function usePasskey() {
  const o = await api("POST", "/signin/passkey/options", {});
  let c; try { c = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(o) }); } catch { throw new Error("The passkey didn't go through. Use your password instead."); }
  await api("POST", "/signin/passkey", { response: c.toJSON() }); await boot();
}
const codeBox = () => h("input", { name: "code", inputmode: "text", autocomplete: "one-time-code", required: true, maxlength: 20, placeholder: "123456" });
function signIn() {
  const user = h("input", { name: "username", type: "email", autocomplete: "username", required: true });
  const pw = h("input", { name: "password", type: "password", autocomplete: "current-password", required: true });
  shell("", h("section", { class: "card" }, h("h1", {}, "Sign In"), form("Sign In", async () => { const r = await api("POST", "/signin", { username: user.value.trim(), password: pw.value }); if (r.step) return secondStep(r.step, user.value.trim()); await boot(); }, field("Email", user), field("Password", pw)),
    passkeysWork() && form("Use a Passkey", usePasskey)));
}
function secondStep(step, name) {
  const code = codeBox();
  shell("", h("section", { class: "card" }, h("h1", {}, "Enter Your Code"), form("Continue", async () => { await api("POST", "/signin/code", { step, code: code.value.trim() }); await boot(); },
    h("input", { type: "hidden", name: "username", autocomplete: "username", value: name }), field("Authenticator Code", code, "Lost your phone? Type one of your recovery codes instead.")), h("p", {}, h("a", { href: "#/", onclick: (e) => { e.preventDefault(); signIn(); } }, "Start Over"))));
  code.focus();
}
function qr(text) {
  const q = qrcode(0, "M"); q.addData(text); q.make();
  const n = q.getModuleCount(); let d = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
  return svg("svg", { class: "qr", viewBox: `0 0 ${n + 8} ${n + 8}`, role: "img", "aria-label": "Code to scan with your authenticator app" }, svg("rect", { width: n + 8, height: n + 8, fill: "#fff" }), svg("path", { d, fill: "#000" }));
}
// Shows the code to scan, checks one code from the app, then shows the recovery codes once.
async function enroll(box, current, done) {
  const { secret, uri } = await api("POST", "/mfa/start", current ? { code: current } : {}), code = codeBox();
  box.replaceChildren(qr(uri), h("p", { class: "hint" }, "Can't scan? Type this key: ", h("span", { class: "path" }, secret.replace(/(.{4})/g, "$1 "))), form("Turn On", async () => {
    const { recovery } = await api("POST", "/mfa/confirm", { code: code.value.trim() });
    box.replaceChildren(h("p", { class: "note good" }, "Your authenticator is on."), h("h2", { class: "row" }, "Save These Recovery Codes"), h("p", { class: "muted" }, "Each one works once if you lose your phone. They won't be shown again. Put them in your password manager."), h("pre", { class: "codes" }, recovery.join("\n")),
      h("div", { class: "row" }, h("button", { class: "btn", type: "button", onclick: async (e) => { await navigator.clipboard.writeText(recovery.join("\n")); e.target.textContent = "Copied"; } }, "Copy Codes"), h("button", { class: "btn primary", type: "button", onclick: done }, "I Saved Them")));
  }, field("Code From the App", code)));
}
async function mfaPage() {
  const box = h("div", {});
  shell("", !me.ready && steps(2), h("section", { class: "card" }, h("h1", {}, "Add Your Authenticator"), h("p", { class: "muted" }, "Open your authenticator app or password manager and scan this. You'll need a code from it each time you sign in."), box));
  await enroll(box, "", boot);
}
function driveRows(existing) {
  const box = h("div", {}), rows = [];
  const add = (d = {}) => {
    const label = h("input", { value: d.label ?? "", maxlength: 60, placeholder: "Main Footage" }), id = h("input", { value: d.driveId ?? "", placeholder: "From the drive's settings in Shade", spellcheck: "false", autocomplete: "off" }), note = h("div", { role: "status" });
    rows.push({ label, id, note }); box.append(h("div", { class: "drive" }, field("Drive Name", label), field("Shade Drive ID", id), note));
  };
  (existing.length ? existing : [{}]).forEach(add);
  return { el: h("div", {}, box, h("button", { type: "button", class: "btn", onclick: () => add() }, "Add Another Drive")), rows, value: () => rows.filter((r) => r.id.value.trim() || r.label.value.trim()).map((r) => ({ label: r.label.value.trim() || "Shade Drive", driveId: r.id.value.trim() })) };
}
function shadeForm(st, set, button, after) {
  const has = set.has.shade, key = h("input", { type: "password", autocomplete: "off", "data-1p-ignore": true, "data-bwignore": true, placeholder: has ? "Saved. Paste a new one to replace it." : "" }), drives = driveRows(st.drives), ends = h("input", { type: "date", value: set.keyExpires }), never = check("This key has no end date", has && !set.keyExpires);
  const sync = () => { ends.disabled = never.box.checked; }; never.box.addEventListener("change", sync); sync();
  return form(button, async () => {
    if (!never.box.checked && !ends.value) throw new Error("Pick the day the key ends, or check the box if it has none.");
    const list = drives.value(); let bad = false;
    for (const r of drives.rows) { if (!r.id.value.trim()) continue; r.note.replaceChildren(h("p", { class: "hint" }, "Asking Shade..."));
      const t = await api("POST", "/shade/test", { apiKey: key.value.trim() || undefined, driveId: r.id.value.trim() });
      r.note.replaceChildren(h("p", { class: `note ${t.ok ? "good" : "bad"}` }, t.ok ? `Connected. ${count(t.folders.length)} top-level folders found.` : REASON[t.reason])); bad ||= !t.ok; }
    if (bad) throw new Error("Fix the drives above, then try again.");
    await api("PUT", "/shade", { apiKey: key.value.trim() || undefined, keyExpires: never.box.checked ? "" : ends.value, drives: list });
    return after();
  }, field("Shade API Key", key, "In Shade: Settings > Integrate > API keys. Use a separate Shade account with the least access that works. The key is encrypted before it's saved."), field("Key Ends On", ends, "You'll hear from Skyvault 30, 7 and 1 days before."), never.el, h("div", { class: "card" }, h("h2", {}, icon("cloud"), "Drives to Back Up"), drives.el));
}
function planForm(p, tz, button, after) {
  const i = { startAt: h("input", { type: "time", value: p.startAt, required: true }), checkDay: h("select", {}, ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, n) => h("option", { value: n, selected: n === p.checkDay }, d))),
    workStart: h("input", { type: "time", value: p.workStart }), workEnd: h("input", { type: "time", value: p.workEnd }), workMBps: h("input", { type: "number", min: 1, max: 5000, value: p.workMBps }), transfers: h("input", { type: "number", min: 1, max: 32, value: p.transfers }), moved: h("input", { type: "number", min: 1, max: 1000000, value: p.movedHoldGB }), deep: h("input", { type: "number", min: 1, max: 100000, value: p.deepGB }) };
  const limit = check("Slow down during work hours, Monday to Friday", p.workLimit), auto = check("Set the work hours speed for me", p.autoSpeed), pct = h("input", { type: "number", min: 10, max: 95, value: p.autoPercent });
  const byHand = field("Work Hours Speed (MB per Second)", i.workMBps, "Used when auto is off, and until the first speed test."), share = field("Use This Much of What's Available (%)", pct, "Skyvault tests the speed every 30 minutes while it copies, then uses this share. The test takes about 20 seconds.");
  const show = () => { share.hidden = !auto.box.checked; }; auto.box.addEventListener("change", show); show();
  return form(button, async () => { await api("PUT", "/plan", { ...p, startAt: i.startAt.value, checkDay: +i.checkDay.value, workLimit: limit.box.checked, workStart: i.workStart.value, workEnd: i.workEnd.value, workMBps: +i.workMBps.value, autoSpeed: auto.box.checked, autoPercent: +pct.value, transfers: +i.transfers.value, movedHoldGB: +i.moved.value, deepGB: +i.deep.value }); return after(); },
    h("div", { class: "two" }, field("Nightly Backup Time", i.startAt, `Time zone: ${tz}`), field("Weekly Check Day", i.checkDay, "Compares every file with Shade, then does the deep check."), field("Files at Once", i.transfers, "8 suits big video files. Try 16 if you have lots of small ones."), field("Ask Before Copying Moved Folders Over (GB)", i.moved, "When a big folder is renamed in Shade, you pick what happens."), field("Weekly Deep Check (GB)", i.deep, "Reads this much in full each week, oldest checks first. 500 covers about 26 TB a year.")),
    limit.el, h("div", { class: "two" }, field("Work Starts", i.workStart), field("Work Ends", i.workEnd)), auto.el, h("div", { class: "two" }, share, byHand));
}
function notifyForm(set, button, after) {
  const n = set.notify, S = "Saved. Paste a new one to replace it.", secret = (on, ph = "") => h("input", { type: "password", autocomplete: "off", "data-1p-ignore": true, "data-bwignore": true, placeholder: on ? S : ph });
  const i = { emailFrom: h("input", { type: "email", value: n.emailFrom }), emailTo: h("input", { value: n.emailTo.join(", ") }), key: secret(set.has.email), acct: h("input", { value: n.twilioAccount, placeholder: "AC...", autocomplete: "off" }), sid: h("input", { value: n.twilioKeySid, placeholder: "SK...", autocomplete: "off" }), sec: secret(set.has.sms), from: h("input", { type: "tel", value: n.smsFrom, placeholder: "+19725550100" }), to: h("input", { value: n.smsTo.join(", "), placeholder: "+19725550100" }), kuma: secret(set.has.kuma, "https://.../api/push/..."), rurl: h("input", { type: "url", value: n.relayUrl, placeholder: "https://helpdesk.example.com" }), rsec: secret(set.has.relay), rclient: h("input", { value: n.relayClient }) };
  const good = check("Also tell me when a backup finishes", n.goodNews);
  const save = () => api("PUT", "/notify", { settings: { emailFrom: i.emailFrom.value.trim(), emailTo: lines(i.emailTo.value), twilioAccount: i.acct.value.trim(), twilioKeySid: i.sid.value.trim(), smsFrom: i.from.value.replace(/[\s()-]/g, ""), smsTo: i.to.value.split(/[,;]+/).map((x) => x.replace(/[\s()-]/g, "")).filter(Boolean), goodNews: good.box.checked, relayUrl: i.rurl.value.trim().toLowerCase().replace(/\/+$/, ""), relayClient: i.rclient.value.trim() }, smtp2goKey: i.key.value.trim() || undefined, twilioSecret: i.sec.value.trim() || undefined, kumaUrl: i.kuma.value.trim() || undefined, relaySecret: i.rsec.value.trim() || undefined });
  const result = h("div", { role: "status" });
  const word = (v) => (v === null ? "Not Set Up" : v ? "Sent" : "Didn't Send");
  return h("div", {}, form(button, async () => { await save(); return after(); },
    h("h2", {}, icon("bell"), "Email (SMTP2GO)"), h("div", { class: "two" }, field("From", i.emailFrom, "An address SMTP2GO is allowed to send for."), field("Send To", i.emailTo, "Separate with commas."), field("SMTP2GO API Key", i.key)),
    h("h2", { class: "row" }, "Text for Critical Alerts (Twilio)"), h("div", { class: "two" }, field("Account SID", i.acct), field("API Key SID", i.sid), field("API Key Secret", i.sec), field("From Number", i.from), field("Send To", i.to, "Limit of 20 texts a day.")),
    h("h2", { class: "row" }, "Helpdesk Tickets"), h("p", { class: "hint" }, "For a helpdesk that takes Uptime Kuma's webhook format at /api/hooks/kuma. Each critical alert opens one ticket. A second message closes it."), h("div", { class: "two" }, field("Helpdesk Address", i.rurl), field("Helpdesk Secret", i.rsec, "Sent as a Bearer token."), field("Client Name", i.rclient, "Optional. Added to the ticket as a tag.")),
    h("h2", { class: "row" }, "Uptime Kuma"), field("Push Monitor Address", i.kuma, "Skyvault checks in every 5 minutes. If the whole NAS goes down, Kuma tells you. Set the monitor to 600 seconds."), good.el),
    h("div", { class: "row" }, h("button", { class: "btn", type: "button", onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { await save(); const r = await api("POST", "/notify/test"); result.replaceChildren(h("p", { class: "note good" }, `Email: ${word(r.email)}. Text: ${word(r.sms)}. Push: ${word(r.push)}. Helpdesk: ${word(r.relay)}. Uptime Kuma: ${word(r.kuma)}.`)); } catch (x) { result.replaceChildren(h("p", { class: "note bad" }, x.message)); } b.disabled = false; } }, "Save and Send a Test")), result);
}
async function setup(n) {
  const go = (k) => () => { location.hash = `#/setup/${k}`; };
  const st = await api("GET", "/status"), set = await api("GET", "/settings");
  const wrap = (title, text, ...kids) => shell("", steps(n), h("section", { class: "card" }, h("h1", {}, title), h("p", { class: "muted" }, text), ...kids, n > 3 && h("div", { class: "row" }, h("a", { href: `#/setup/${n - 1}` }, "Back"))));
  if (n === 3) return wrap("Connect Shade", "Skyvault only reads from Shade. It has no way to change or delete anything there.", shadeForm(st, set, "Test and Save", go(4)));
  if (!st.drives.length) return go(3)();
  if (n === 4) {
    const d = await api("GET", "/storage");
    return wrap("Check the Storage", "This is the TrueNAS dataset where your footage will live.", !d.ready ? h("p", { class: "note bad" }, "Skyvault can't write here yet. In TrueNAS, give the apps user (568) full control of the dataset, then refresh this page.") : [h("p", { class: "note good" }, "The dataset is ready."), h("dl", {}, h("dt", {}, "Free Space"), h("dd", {}, size(d.free)), h("dt", {}, "Total Space"), h("dd", {}, size(d.total))), h("p", { class: "muted" }, "Leave at least 20 percent free. For every 10 TB of footage, plan on 12.5 TB of space, plus room to grow.")], h("div", { class: "row" }, h("button", { class: "btn primary", disabled: !d.ready, onclick: go(5) }, "Next")));
  }
  if (n === 5) return trial(st, wrap, go);
  if (n === 6) return wrap("Pick a Schedule", "The first copy starts right away and runs until it's done. After that, only new and changed files are copied.", planForm(set.plan, set.timeZone, "Save and Continue", go(7)));
  if (n === 7) return wrap("Set Up Alerts", "Pick at least one. Alerts never include file or drive names.", notifyForm(set, "Save and Continue", go(8)));
  const off = !set.has.email && !set.has.sms && !set.has.kuma && !set.has.relay;
  return wrap("Ready to Start", `${st.drives.length === 1 ? "One Shade drive" : `${st.drives.length} Shade drives`} will be copied to this TrueNAS.`,
    h("ul", {}, h("li", {}, "Files are copied, then checked against Shade."), h("li", {}, "When a file changes in Shade, the older version is kept."), h("li", {}, "When a file is deleted in Shade, your backup keeps it."), h("li", {}, "Skyvault never deletes a backup.")),
    off && h("p", { class: "note warn" }, "No alerts are set up, so you'd have to check this page yourself."),
    form("Start Backing Up", async () => { await api("POST", "/finish"); location.hash = "#/"; await boot(); }));
}
async function trial(st, wrap, go) {
  const drive = h("select", {}, st.drives.map((d) => h("option", { value: d.id }, d.label))), folder = h("select", {}, h("option", { value: "" }, "Loading folders...")), out = h("div", { role: "status" });
  const load = async () => { const d = st.drives.find((x) => x.id === +drive.value), t = await api("POST", "/shade/test", { driveId: d.driveId }); folder.replaceChildren(...(t.ok ? t.folders : []).map((f) => h("option", { value: f }, f))); if (!folder.children.length) folder.append(h("option", { value: "" }, "No folders found")); };
  drive.addEventListener("change", load);
  const next = h("button", { class: "btn", type: "button", onclick: go(6) }, "Skip or Continue");
  wrap("Try One Folder", "Pick a small folder. Skyvault copies it twice: once to measure the speed, once to prove finished files get skipped.", form("Run the Test", async () => {
    const { run } = await api("POST", "/trial", { drive: +drive.value, folder: folder.value });
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const r = await api("GET", `/runs/${run}`);
      if (r.status === "queued" || r.status === "running") { out.replaceChildren(h("p", { class: "hint" }, "Copying. You can wait here.")); continue; }
      out.replaceChildren();
      if (r.status !== "done") throw new Error(REASON[r.reason] ?? "The test didn't finish.");
      const sec = Math.max(1, (r.ended_at - r.started_at) / 1000), rate = r.bytes / sec;
      next.className = "btn primary"; next.textContent = "Continue";
      return `It works. ${count(r.files)} files, ${size(r.bytes)}, about ${size(rate)} per second. At that speed, every 10 TB takes about ${span(10e12 / Math.max(1, rate))}. Small tests often look slower than the real thing.`;
    }
  }, field("Drive", drive), field("Folder", folder)), out, h("div", { class: "row" }, next));
  await load();
}

// ---------- Pages ----------
const HEAD = { ok: ["ok", "All Good", "Your Footage Is Backed Up"], running: ["warn", "Working", "Backup Is Running"], waiting: ["", "Waiting", "First Backup Is Coming Up"], paused: ["warn", "Paused", "Backups Are Paused"], warning: ["warn", "Heads Up", "Something Needs a Look"], danger: ["danger", "Needs Attention", "Something Needs Fixing"] };
async function overview() {
  const st = await api("GET", "/status"), live = st.live, s = live?.stats, admin = me.who.role === "admin", [tone, word, title] = HEAD[st.state];
  const pct = s?.totalBytes ? Math.floor((s.bytes / s.totalBytes) * 100) : null;
  const act = (text, fn, cls = "btn") => h("button", { class: cls, onclick: async (e) => { e.currentTarget.disabled = true; try { await fn(); } finally { await route(); } } }, text);
  const text = live ? (live.kind === "copy" ? `Copying ${live.driveLabel} from Shade.` : live.kind === "drill" ? `Restoring a few files from ${live.driveLabel} to prove it works.` : `Comparing ${live.driveLabel} with Shade.`) : st.alerts[0]?.body ?? (st.paused ? "Nothing runs until you turn backups back on." : `Next backup: ${when(st.nextCopy)}.`);
  shell("",
    h("section", { class: "hero card" }, ring(live && live.kind === "copy" ? pct ?? 0 : st.state === "waiting" ? 0 : 100, live && st.state === "running" ? "" : tone, live && live.kind === "copy" ? (pct === null ? "..." : `${pct}%`) : st.state === "ok" ? "OK" : live ? "..." : "!"),
      h("div", {}, pill(word, tone), h("h1", {}, title), h("p", { class: "muted" }, text),
        live && s && h("p", { class: "num" }, live.kind === "copy" ? `${size(s.bytes)} of ${size(s.totalBytes)} listed so far  ·  ${size(s.speed)} per second  ·  ${span(s.eta)} left` : `${count(s.checks)} files compared`),
        admin && h("div", { class: "row" }, live ? act("Stop This Run", () => api("POST", "/runs/stop")) : !st.paused && act("Back Up Now", () => api("POST", "/runs", { kind: "copy" }), "btn primary"), !live && !st.paused && act("Check Now", () => api("POST", "/runs", { kind: "check" })), act(st.paused ? "Resume Backups" : "Pause Backups", () => api("PUT", "/pause", { paused: !st.paused }), st.paused ? "btn primary" : "btn")))),
    st.alerts.length > 0 && h("section", { class: "card" }, h("h2", {}, icon("bell"), "Open Alerts"), st.alerts.map((a) => h("p", {}, pill(a.severity === "critical" ? "Critical" : "Warning", a.severity === "critical" ? "danger" : "warn"), " ", h("strong", {}, a.title), a.subject && ` (${a.subject})`))),
    st.drives.filter((d) => d.held).map((d) => h("section", { class: "card" }, h("h2", {}, icon("cloud"), "Footage Was Moved in Shade"), h("p", {}, `${count(d.held.files)} files (${size(d.held.bytes)}) in ${d.label} look renamed or moved. They're on hold. Everything else is still backing up.`),
      h("dl", { class: "left" }, h("dt", {}, "Was In"), h("dd", { class: "path" }, d.held.from), h("dt", {}, "Now In"), h("dd", { class: "path" }, d.held.to)),
      admin && [h("div", { class: "row" }, act("Move My Copy to Match", () => api("POST", `/drives/${d.id}/moved`, { choice: "move" }), "btn primary"), act("Download Again", () => api("POST", `/drives/${d.id}/moved`, { choice: "download" }))), h("p", { class: "hint" }, `Moving takes minutes and no extra space. Downloading again uses ${size(d.held.bytes)} more space and keeps both copies.`)])),
    admin && live?.kind === "copy" && speedCard(st),
    h("div", { class: "grid" },
      h("section", { class: "card" }, h("h2", {}, icon("drive"), "Backup Storage"), st.disk.ok ? [meter(st.disk.percent), h("dl", {}, h("dt", {}, "Used"), h("dd", {}, `${size(st.disk.used)} (${st.disk.percent}%)`), h("dt", {}, "Free"), h("dd", {}, size(st.disk.free)), h("dt", {}, "Snapshots"), h("dd", {}, { ok: `${count(st.snapshots.count)}, newest ${when(st.snapshots.newest)}`, late: `Late, newest ${when(st.snapshots.newest)}`, none: "None Yet", unseen: "Can't Be Seen" }[st.snapshots.state]))] : h("p", {}, "The dataset can't be read.")),
      h("section", { class: "card" }, h("h2", {}, icon("cloud"), "Shade Drives"), h("dl", {}, st.drives.slice(0, 15).flatMap((d) => [h("dt", {}, d.label), h("dd", {}, d.enabled ? (d.lastCopy ? when(d.lastCopy) : "First Copy Pending") : "Off")]))),
      h("section", { class: "card" }, h("h2", {}, icon("lock"), "Originals in Shade"), pill("Read Only", "ok"), h("p", { class: "muted" }, "Skyvault can't change or delete anything in Shade."), h("dl", {}, h("dt", {}, "Shade Key"), h("dd", {}, st.keyDays === null ? "No End Date" : st.keyDays < 0 ? "Ended" : `${count(st.keyDays)} Days Left`)))));
  again(live || st.queued ? 4000 : 20000);
}
// Change the speed while a copy runs.
function speedCard(st) {
  const v = st.speed, note = h("div", { role: "status" }), mode = v.choice.mode, mb = (b) => `${count(Math.round(b / 1e6))} MB per second`;
  const send = async (f) => { try { await f(); await route(); } catch (e) { note.replaceChildren(h("p", { class: "note bad" }, e.message)); } };
  const pick = (m, text) => h("button", { class: `btn ${mode === m ? "primary" : ""}`, type: "button", "aria-pressed": String(mode === m), onclick: () => send(() => api("PUT", "/speed", { mode: m })) }, text);
  const own = h("input", { type: "number", min: 1, max: 5000, required: true, value: v.choice.MBps ?? "" }), files = h("input", { type: "number", min: 1, max: 32, required: true, value: v.transfers });
  const why = v.testing ? "Testing the speed now." : mode === "auto" ? (!v.work ? "Nights and weekends run at full speed." : v.auto && v.line ? `Work hours: ${v.percent}% of what's available.` : "Work hours limit.") : "You picked this. It goes back to Auto when this copy ends.";
  return h("section", { class: "card" }, h("h2", {}, icon("clock"), "Speed"),
    h("dl", {}, h("dt", {}, "Limit Right Now"), h("dd", {}, v.testing ? "Testing" : !v.live ? "Set When the Copy Started" : v.limit ? mb(v.limit) : "Full Speed"), h("dt", {}, "Last Speed Test"), h("dd", {}, v.line ? `${mb(v.line.bps)}, ${when(v.line.at)}` : "Not Yet")), h("p", { class: "hint" }, why),
    v.history.length > 1 && bars(v.history.slice(-15)),
    h("div", { class: "row" }, pick("auto", "Auto"), pick("slow", "Slow"), pick("full", "Full Speed"), h("button", { class: "btn", type: "button", disabled: v.testing || v.waiting, onclick: () => send(() => api("POST", "/speed/test", {})) }, v.testing || v.waiting ? "Testing..." : "Test Speed Now")),
    h("div", { class: "two" }, form("Set Speed", async () => { await api("PUT", "/speed", { mode: "fixed", MBps: +own.value }); own.blur(); await route(); }, field("Your Own Limit (MB per Second)", own)),
      form("Change Files at Once", async () => { await api("PUT", "/speed/files", { transfers: +files.value }); files.blur(); await route(); }, field("Files at Once", files, "Restarts the copy. Files that were partway done start over."))), note);
}
function bars(list) {
  const top = Math.max(...list.map((x) => x.bps));
  return h("div", { class: "bars" }, svg("svg", { viewBox: `0 0 ${list.length * 20} 60`, preserveAspectRatio: "xMinYMax meet", role: "img", "aria-label": `Last ${list.length} speed tests, from ${Math.round(Math.min(...list.map((x) => x.bps)) / 1e6)} to ${Math.round(top / 1e6)} megabytes per second` }, ...list.map((x, i) => { const t = Math.max(2, (x.bps / top) * 58), b = svg("rect", { x: i * 20 + 2, y: 60 - t, width: 16, height: t, rx: 3 }); b.append(svg("title", {}, `${Math.round(x.bps / 1e6)} MB per second, ${when(x.at)}`)); return b; })), h("p", { class: "hint" }, `Last ${list.length} speed tests. Best: ${count(Math.round(top / 1e6))} MB per second.`));
}
async function drivesPage() {
  const st = await api("GET", "/status");
  shell("drives", h("h1", {}, "Drives"), st.drives.map((d) => { const c = d.lastCheck; return h("section", { class: "card" }, h("h2", {}, icon("cloud"), d.label, " ", d.enabled ? pill("On", "ok") : pill("Off")),
    h("dl", {}, h("dt", {}, "Last Backup"), h("dd", {}, when(d.lastCopy)), h("dt", {}, "Last Check"), h("dd", {}, when(c?.t)), h("dt", {}, "Files That Match"), h("dd", {}, c ? count(c.matched) : "Not Yet"), h("dt", {}, "Missing or Different"), h("dd", {}, c ? count(c.missing + c.differ) : "Not Yet"), h("dt", {}, "Gone From Shade, Kept Here"), h("dd", {}, c ? count(c.gone) : "Not Yet"), h("dt", {}, "Read in Full So Far"), h("dd", {}, d.read?.bytes ? `${size(d.read.readBytes)} of ${size(d.read.bytes)} (${Math.floor((d.read.readBytes / d.read.bytes) * 100)}%)` : "Not Yet"), h("dt", {}, "Compares By"), h("dd", {}, d.compare), h("dt", {}, "Folder"), h("dd", { class: "path" }, d.folder)),
    me.who.role === "admin" && h("div", { class: "row" }, h("button", { class: "btn", onclick: async () => { await api("PATCH", `/drives/${d.id}`, { enabled: !d.enabled }); await route(); } }, d.enabled ? "Turn Off" : "Turn On"))); }));
}
const pageNo = () => Number(new URLSearchParams(location.hash.split("?")[1]).get("page")) || 1;
const pager = (p, base) => p.pages > 1 && h("nav", { class: "row", "aria-label": "Pages" }, p.page > 1 && h("a", { class: "btn", href: `#/${base}?page=${p.page - 1}` }, "Newer"), h("span", {}, `Page ${p.page} of ${p.pages}`), p.page < p.pages && h("a", { class: "btn", href: `#/${base}?page=${p.page + 1}` }, "Older"));
async function history() {
  const p = await api("GET", `/runs?page=${pageNo()}`);
  const what = (r) => r.status === "queued" && r.not_before > Date.now() ? `Trying again ${when(r.not_before)}` : r.reason ? REASON[r.reason] ?? r.reason : r.kind === "drill" ? `${count(r.matched)} of ${count(r.matched + r.differ)} files restored and matched` : r.kind === "move" ? `${count(r.files)} files moved, ${size(r.bytes)}` : r.kind === "check" || r.kind === "deep" ? `${count(r.matched)} match, ${count(r.missing + r.differ)} to review${r.kind === "deep" ? `, ${size(r.bytes)} read in full` : ""}` : `${count(r.files)} files, ${size(r.bytes)}${r.replaced ? `, ${count(r.replaced)} older versions kept` : ""}`;
  shell("history", h("h1", {}, "History"), h("section", { class: "card scroll" }, p.items.length ? h("table", {}, h("thead", {}, h("tr", {}, ["Job", "Drive", "Result", "Details", "Finished"].map((t, i) => h("th", { scope: "col", class: i === 4 ? "hide-s" : "" }, t)))), h("tbody", {}, p.items.map((r) => h("tr", {}, h("td", {}, h("a", { href: `#/run/${r.id}` }, KIND[r.kind])), h("td", {}, r.driveLabel), h("td", {}, pill(STATUS[r.status], TONE[r.status])), h("td", { class: "num" }, what(r)), h("td", { class: "hide-s" }, when(r.ended_at)))))) : h("p", {}, "Nothing has run yet."), pager(p, "history")));
}
async function runPage(id) {
  const r = await api("GET", `/runs/${id}`);
  shell("history", h("p", {}, h("a", { href: "#/history" }, "Back to History")), h("section", { class: "card" }, h("h1", {}, `${KIND[r.kind]}: ${r.driveLabel}`), pill(STATUS[r.status], TONE[r.status]), r.reason && h("p", {}, REASON[r.reason]),
    h("dl", {}, [["Started", when(r.started_at)], ["Finished", when(r.ended_at)], ["Files Copied", count(r.files)], ["Data Copied", size(r.bytes)], ["Older Versions Kept", count(r.replaced)], ["Files That Match", count(r.matched)], ["Missing Here", count(r.missing)], ["Different", count(r.differ)], ["Gone From Shade, Kept Here", count(r.gone)], ["Couldn't Read", count(r.errors)]].flatMap(([a, b]) => [h("dt", {}, a), h("dd", {}, b)]))),
    r.problems.length > 0 && h("section", { class: "card" }, h("h2", {}, "Files to Review"), h("p", { class: "muted" }, "The first 15."), r.problems.map((x) => h("p", { class: "path" }, pill({ missing: "Missing Here", different: "Different", unreadable: "Couldn't Read" }[x.problem] ?? "Copy Problem", "warn"), " ", x.path))));
}
async function alertsPage() {
  const p = await api("GET", `/alerts?page=${pageNo()}`);
  shell("alerts", h("h1", {}, "Alerts"), !p.items.length && h("section", { class: "card" }, h("p", {}, "No alerts so far. Nice.")), p.items.map((a) => h("section", { class: "card" }, pill(a.resolvedAt ? "Fixed" : a.severity === "critical" ? "Critical" : "Warning", a.resolvedAt ? "ok" : a.severity === "critical" ? "danger" : "warn"), h("h2", {}, a.title, a.subject && ` (${a.subject})`), h("p", { class: "muted" }, a.body), h("p", { class: "hint" }, `Started ${when(a.openedAt)}${a.resolvedAt ? `, fixed ${when(a.resolvedAt)}` : ""}${a.ackedAt ? ", seen" : ""}`), me.who.role === "admin" && !a.resolvedAt && !a.ackedAt && h("button", { class: "btn", onclick: async () => { await api("POST", `/alerts/${a.id}/ack`); await route(); } }, a.oneTime ? "I Checked This" : "Mark as Seen"))), pager(p, "alerts"));
}
async function pushOn(key) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) throw new Error("This browser can't get push alerts here. On an iPhone, add Skyvault to the Home Screen first. Push also needs the Cloudflare address, not the local one.");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked for this site.");
  const reg = await navigator.serviceWorker.ready, raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const j = (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw })).toJSON();
  await api("POST", "/push", { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth });
}
function reportCard(set) {
  const rp = set.report, on = check("Send a weekly report by email", rp.on), at = h("input", { type: "time", value: rp.at, required: true }), out = h("div", { role: "status" });
  const day = h("select", {}, ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, n) => h("option", { value: n, selected: n === rp.day }, d)));
  return h("section", { class: "card" }, h("h2", {}, icon("clock"), "Weekly Report"), h("p", { class: "muted" }, "Goes out through SMTP2GO to the same people who get email alerts. Numbers only, no file or drive names."),
    form("Save Report", async () => { await api("PUT", "/report", { on: on.box.checked, day: +day.value, at: at.value }); return "Saved."; }, on.el, h("div", { class: "two" }, field("Day", day), field("Time", at))),
    h("div", { class: "row" }, h("button", { class: "btn", type: "button", onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { const r = await api("POST", "/report/send", {}); out.replaceChildren(h("p", { class: `note ${r.email ? "good" : "bad"}` }, r.email ? "Sent. Check your inbox." : r.email === null ? "Set up email above first." : "SMTP2GO didn't take it. Check the key and the From address.")); } catch (x) { out.replaceChildren(h("p", { class: "note bad" }, x.message)); } b.disabled = false; } }, "Send It Now")), out);
}
function signInCard(set) {
  if (me.who.door !== "lan") return h("section", { class: "card" }, h("h2", {}, icon("lock"), "Sign-In"), h("p", {}, "You came in through Cloudflare, so Cloudflare handles your second step. The owner account is managed from the office address."));
  const box = h("div", {}), code = codeBox(), name = h("input", { maxlength: 60, placeholder: "My Laptop", required: true });
  return h("section", { class: "card" }, h("h2", {}, icon("lock"), "Sign-In"), h("dl", {}, h("dt", {}, "Authenticator"), h("dd", {}, "On"), h("dt", {}, "Recovery Codes Left"), h("dd", {}, set.mfa.recoveryLeft)),
    h("h2", { class: "row" }, "Passkeys"), set.mfa.passkeys.map((k) => h("div", { class: "row" }, h("span", {}, `${k.name} (${k.host})`), h("button", { class: "btn", type: "button", onclick: async () => { await api("POST", `/passkeys/${k.id}/remove`, {}); await route(); } }, "Remove"))),
    passkeysWork() ? form("Add a Passkey", async () => { const o = await api("POST", "/passkeys/options", {}); let c; try { c = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(o) }); } catch { throw new Error("Your browser didn't make the passkey. It needs a trusted certificate. See Help."); } await api("POST", "/passkeys", { name: name.value.trim(), response: c.toJSON() }); await route(); }, field("Passkey Name", name))
      : h("p", { class: "hint" }, "Passkeys need a name with a trusted certificate, not a plain number address. See Help."),
    h("h2", { class: "row" }, "New Phone or New Codes"), box, form("Set Up Again", async () => { await enroll(box, code.value.trim(), route); code.value = ""; }, field("Current Authenticator or Recovery Code", code)));
}
// ---------- Restore ----------
let place = { path: "drives", words: "", page: 1, older: "" };
async function restorePage() {
  const st = await api("GET", "/status"), at = (p) => { place = { path: "drives", words: "", page: 1, older: "", ...p }; restorePage().catch((e) => note.replaceChildren(h("p", { class: "note bad" }, e.message))); };
  const note = h("div", { role: "status" }), find = h("input", { type: "search", value: place.words, minlength: 2, placeholder: "Part of a file or folder name" });
  const slug = Object.fromEntries(st.drives.map((d) => [d.folder.split("/")[1], d.label])), nice = (part, i) => (i === 0 ? { drives: "Current Files", versions: "Older Versions" }[part] : i === 1 ? slug[part] ?? part : part);
  const r = place.older ? await api("POST", "/files/older", { path: place.older, page: place.page }) : place.words ? await api("POST", "/files/search", { path: place.path, words: place.words, page: Math.min(place.page, 10) }) : await api("POST", "/files/list", { path: place.path, page: place.page });
  const parts = place.path.split("/"), get = async (path) => { try { const { token } = await api("POST", "/files/link", { path }); const a = h("a", { href: `/api/v1/files/get/${token}`, download: "" }); document.body.append(a); a.click(); a.remove(); } catch (e) { note.replaceChildren(h("p", { class: "note bad" }, e.message)); } };
  const link = (text, fn) => h("button", { class: "link", type: "button", onclick: fn }, text);
  const drills = await drillCard();
  shell("restore", h("h1", {}, "Restore"), h("p", { class: "muted" }, "Find a file and download it. Nothing here changes your backup."),
    h("section", { class: "card" }, h("div", { class: "row first" }, ["drives", "versions"].map((a) => h("button", { class: `btn ${parts[0] === a && !place.older ? "primary" : ""}`, type: "button", onclick: () => at({ path: a }) }, a === "drives" ? "Current Files" : "Older Versions"))),
      form("Search Here", async () => { at({ path: place.path, words: find.value.trim() }); }, field("Search", find)),
      h("nav", { class: "crumbs", "aria-label": "Folder" }, parts.map((x, i) => [i > 0 && " / ", link(nice(x, i), () => at({ path: parts.slice(0, i + 1).join("/") }))])),
      place.older && h("p", {}, `Older versions of ${place.older.split("/").pop()}`), note, r.short && h("p", { class: "note warn" }, "There may be more. Open a folder first, then search again."),
      r.items.length ? h("ul", { class: "files" }, r.items.map((f) => h("li", {}, h("div", {}, f.folder ? link(f.name, () => at({ path: f.path })) : h("strong", { class: "path" }, f.name), h("p", { class: "hint path" }, f.folder ? "Folder" : `${size(f.size)}, ${when(f.changedAt)}`, (place.words || place.older) && ` in ${f.path.split("/").slice(0, -1).map(nice).join(" / ")}`)),
        !f.folder && h("div", { class: "row first" }, f.path.startsWith("drives/") && h("button", { class: "btn", type: "button", onclick: () => at({ path: place.path, older: f.path }) }, "Older Versions"), h("button", { class: "btn primary", type: "button", onclick: () => get(f.path) }, "Download"))))) : h("p", {}, place.older ? "No older versions. This file hasn't changed since it was first copied." : place.words ? "Nothing matches here." : "This folder is empty."),
      r.pages > 1 && h("nav", { class: "row", "aria-label": "Pages" }, r.page > 1 && h("button", { class: "btn", type: "button", onclick: () => at({ ...place, page: r.page - 1 }) }, "Back"), h("span", {}, `Page ${r.page} of ${r.pages}`), r.page < r.pages && h("button", { class: "btn", type: "button", onclick: () => at({ ...place, page: r.page + 1 }) }, "More"))), drills);
}
// ---------- Restore drill ----------
async function drillCard() {
  const p = await api("GET", "/drills"), set = await api("GET", "/settings"), out = h("div", { role: "status" }), last = p.items[0];
  const on = check("Run a restore drill every month", set.drill.on), day = h("input", { type: "number", min: 1, max: 28, value: set.drill.day, required: true });
  return h("section", { class: "card" }, h("h2", {}, icon("shield"), "Restore Drill", " ", last && pill(last.ok ? "Passed" : "Didn't Pass", last.ok ? "ok" : "danger")), h("p", { class: "muted" }, "Restores up to 5 random files from each drive, compares every byte with Shade, then emails you the proof."),
    h("dl", {}, h("dt", {}, "Last Drill"), h("dd", {}, when(last?.at)), last && [h("dt", {}, "Restored"), h("dd", {}, `${count(last.files.length)} files, ${size(last.bytes)}`), h("dt", {}, "Restore Speed"), h("dd", {}, `${size(last.bytes / (last.ms / 1000))} per second`)], h("dt", {}, "Next Drill"), h("dd", {}, p.running ? "Running Now" : p.next ? when(p.next) : "Off")),
    last && h("details", {}, h("summary", {}, "Files in the Last Drill"), last.files.map((f) => h("p", { class: "path" }, pill(f.ok ? "Match" : "No Match", f.ok ? "ok" : "danger"), " ", f.path, h("br"), h("span", { class: "hint" }, `SHA-256 ${f.sha256 || "none"}`)))),
    form("Save Drill", async () => { await api("PUT", "/drill", { on: on.box.checked, day: +day.value }); return "Saved."; }, on.el, field("Day of the Month", day, "1 to 28. It starts at your nightly backup time.")),
    h("div", { class: "row" }, h("button", { class: "btn", type: "button", disabled: p.running, onclick: async (e) => { e.currentTarget.disabled = true; try { await api("POST", "/drills", {}); out.replaceChildren(h("p", { class: "note good" }, "The drill is on its way. Watch it in History.")); } catch (x) { out.replaceChildren(h("p", { class: "note bad" }, x.message)); } } }, "Run a Drill Now")), out);
}
// ---------- Cold footage ----------
let cold = { months: 12, at: "", page: 1 };
const AGE = { 6: "6 Months", 12: "1 Year", 24: "2 Years" };
async function coldPage() {
  const go = (c) => { cold = { months: cold.months, at: "", page: 1, ...c }; coldPage().catch((e) => out.replaceChildren(h("p", { class: "note bad" }, e.message))); };
  const out = h("div", { role: "status" }), ask = { months: cold.months, at: cold.at, page: cold.page, ...(cold.drive ? { drive: cold.drive } : {}) };
  const r = await api("POST", "/cold", ask), t = r.totals, money = (b) => (r.bill && t.bytes ? `about ${(b / t.bytes * r.bill).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })} a month` : "");
  const head = [h("h1", {}, "Cold Footage"), h("p", { class: "muted" }, "Footage nobody has changed in a while.")];
  if (!t.asOf) return shell("cold", ...head, h("section", { class: "card" }, h("p", {}, "Nothing to show yet. This fills in after the first backup and check are done.")));
  const bill = h("input", { type: "number", min: 0, max: 1000000, step: "0.01", value: r.bill || "" }), top = Math.max(...r.items.map((f) => f.coldBytes), 1);
  const save = async () => { const { csv } = await api("POST", "/cold/csv", ask), u = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" })), a = h("a", { href: u, download: `skyvault-cold-${cold.months}-months.csv` }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 10000); };
  const parts = cold.at ? cold.at.split("/") : [], label = r.items[0]?.driveLabel ?? "Drive";
  shell("cold", ...head,
    h("div", { class: "grid" }, t.ages.map((a) => h("section", { class: `card pick ${a.months === cold.months ? "on" : ""}` }, h("h2", {}, icon("clock"), `Unchanged for ${AGE[a.months]}`), h("p", { class: "big num" }, size(a.bytes)), h("p", { class: "muted num" }, `${t.bytes ? Math.floor((a.bytes / t.bytes) * 100) : 0}% of ${size(t.bytes)}, ${count(a.files)} files`), money(a.bytes) && h("p", { class: "num" }, h("strong", {}, money(a.bytes))), h("button", { class: `btn ${a.months === cold.months ? "primary" : ""}`, type: "button", "aria-pressed": String(a.months === cold.months), onclick: () => go({ months: a.months, at: cold.at, drive: cold.drive }) }, a.months === cold.months ? "Showing Below" : "Show Folders")))),
    t.unsteady && h("p", { class: "note warn" }, "Shade's file dates weren't steady on at least one drive, so treat these numbers as a rough guess."),
    h("section", { class: "card" }, h("h2", {}, icon("drive"), `Folders Unchanged for ${AGE[cold.months]}`),
      cold.drive && h("nav", { class: "crumbs", "aria-label": "Folder" }, h("button", { class: "link", type: "button", onclick: () => go({}) }, "All Drives"), " / ", h("button", { class: "link", type: "button", onclick: () => go({ drive: cold.drive }) }, label), parts.map((x, i) => [" / ", h("button", { class: "link", type: "button", onclick: () => go({ drive: cold.drive, at: parts.slice(0, i + 1).join("/") }) }, x)])), out,
      r.items.length ? h("ul", { class: "files" }, r.items.map((f) => h("li", {}, h("div", {}, f.more ? h("button", { class: "link", type: "button", onclick: () => go({ drive: f.drive, at: f.path }) }, f.name) : h("strong", { class: "path" }, f.name),
        h("p", { class: "hint num" }, `${cold.drive ? "" : `${f.driveLabel}. `}${size(f.coldBytes)} cold of ${size(f.bytes)}. Newest change ${new Date(f.newest).toLocaleDateString("en-US", { month: "short", year: "numeric" })}.`), meter2(f.coldBytes / top, `${size(f.coldBytes)} cold`)),
        h("div", {}, f.hereBytes >= f.bytes ? pill("Backed Up", "ok") : pill(`${Math.floor((f.hereBytes / f.bytes) * 100)}% Backed Up`, "warn"), h("p", { class: "hint num" }, `${f.bytes ? Math.floor((f.readBytes / f.bytes) * 100) : 100}% read in full`))))) : h("p", {}, "Nothing here is that old."),
      r.pages > 1 && h("nav", { class: "row", "aria-label": "Pages" }, r.page > 1 && h("button", { class: "btn", type: "button", onclick: () => go({ ...cold, page: r.page - 1 }) }, "Back"), h("span", {}, `Page ${r.page} of ${r.pages}`), r.page < r.pages && h("button", { class: "btn", type: "button", onclick: () => go({ ...cold, page: r.page + 1 }) }, "More")),
      h("div", { class: "row" }, h("button", { class: "btn", type: "button", onclick: save }, "Save as a Spreadsheet")), h("p", { class: "hint" }, `From the Shade listing on ${when(t.asOf)}. "Unchanged" doesn't mean unwatched, so ask around first. Skyvault never removes anything.`)),
    h("section", { class: "card" }, h("h2", {}, "Storage Cost (Optional)"), form("Save", async () => { await api("PUT", "/cold/bill", { monthly: +bill.value || 0 }); await coldPage(); }, field("Storage Cost per Month ($)", bill, "Leave it empty to hide dollar figures. They split this number evenly by size, so treat them as a rough guide."))));
}
const meter2 = (part, text) => h("div", { class: "meter thin" }, svg("svg", { viewBox: "0 0 100 10", preserveAspectRatio: "none", role: "img", "aria-label": text }, svg("rect", { x: 0, y: 0, height: 10, width: Math.max(1, part * 100) })));
async function settingsPage() {
  const st = await api("GET", "/status"), set = await api("GET", "/settings"), log = await api("GET", "/audit"), a = set.access, ok = () => "Saved.";
  const team = h("input", { value: a.teamDomain, placeholder: "yourteam.cloudflareaccess.com" }), aud = h("input", { value: a.aud, autocomplete: "off", spellcheck: "false" }), admins = h("input", { value: a.admins.join(", ") });
  shell("settings", h("h1", {}, "Settings"),
    h("section", { class: "card" }, h("h2", {}, icon("cloud"), "Shade"), shadeForm(st, set, "Test and Save", ok)),
    h("section", { class: "card" }, h("h2", {}, icon("clock"), "Schedule and Speed"), planForm(set.plan, set.timeZone, "Save Schedule", ok)),
    h("section", { class: "card" }, notifyForm(set, "Save Alerts", ok)),
    reportCard(set), signInCard(set),
    h("section", { class: "card" }, h("h2", {}, icon("bell"), "Push Alerts on This Device"), form("Turn On Push", async () => { await pushOn(set.vapidPublic); return "Push is on for this device."; })),
    h("section", { class: "card" }, h("h2", {}, icon("lock"), "Cloudflare Access"), h("p", { class: "muted" }, "For getting in from outside the office. The tunnel turns everybody away until this is filled in."), form("Save Access", async () => { await api("PUT", "/access", { teamDomain: team.value.trim().toLowerCase(), aud: aud.value.trim().toLowerCase(), admins: lines(admins.value.toLowerCase()) }); return "Saved."; }, field("Team Domain", team), field("Audience Tag", aud), field("Admin Emails", admins, "Anybody else Cloudflare lets in can look, not change things."))),
    h("section", { class: "card scroll" }, h("h2", {}, "Activity Log"), h("table", {}, h("tbody", {}, log.items.map((x) => h("tr", {}, h("td", {}, when(x.at)), h("td", {}, x.actor), h("td", {}, x.action.replace(".", ": ").replaceAll("_", " ")), h("td", {}, x.detail)))))));
}
function help() {
  const q = (t, ...b) => h("section", { class: "card" }, h("h2", {}, t), ...b.map((x) => h("p", {}, x)));
  shell("help", h("h1", {}, "Help"),
    q("Get a File Back", "Open Restore. Search or browse, then choose Download. Older Versions shows earlier copies of the same file.", "For a whole folder, use TrueNAS instead: current files are in drives, older versions are in versions, sorted by date."),
    q("What the Checks Mean", "A Check compares every file's name and size with Shade. A Deep Check reads files in full from both places. Shade doesn't offer file fingerprints, so a full read is the only true test. Each week it picks up where it left off, so every file gets its turn. Then it starts over.", "If a file doesn't match, Skyvault copies again and reads it a second time before it tells you."),
    q("Gone From Shade, Kept Here", "Somebody deleted or renamed these in Shade. Your copy stays until you remove it yourself in TrueNAS."),
    q("Speed", "During work hours, Skyvault tests the speed every 30 minutes and uses 80% of what's available. The copy itself is the test, so nothing extra is downloaded. If Shade is the slow part, the number reflects Shade, not your internet line.", "While a copy runs, use the Speed card on Overview to go slower, faster, or set your own number. It changes within seconds."),
    q("Restore Drill", "Once a month Skyvault restores up to 5 random files from each drive to a scratch folder, compares every byte with Shade, then cleans up. The proof goes out by email. Files are numbered in the email, never named."),
    q("Cold Footage", "Shows what nobody has changed in 6, 12 or 24 months. Shade doesn't tell Skyvault when a file was last watched, so ask around before anybody removes something. Skyvault can't remove it for you."),
    q("Footage Was Moved in Shade", "Somebody renamed or moved a big folder. Move My Copy to Match does the same on your backup, then reads 20 of the files in full to prove they're right. Download Again fetches everything and keeps both copies."),
    q("Snapshots", "Snapshots are your best protection from ransomware, because Skyvault can't change them. In TrueNAS: Data Protection > Periodic Snapshot Tasks. Keep the usual name, auto-%Y-%m-%d_%H-%M, so Skyvault can read the date."),
    q("Helpdesk Tickets", "Use your helpdesk's address and its webhook secret. If it can't be reached, the ticket goes out as soon as it can."),
    q("Passkeys", "Browsers only allow passkeys on a real name with a trusted certificate. Put own-cert.pem and own-key.pem in the tls folder of the skyvault-data dataset, then restart the app. Without them, use the authenticator."),
    q("Shade Refused the Key", "Make a new key in Shade under Settings > Integrate > API keys. Paste it in Settings, then choose Test and Save."),
    q("Forgot the Password or Lost Your Phone", "In TrueNAS, open the app's shell and run: skyvault reset-owner. Restart the app and use the new setup code from its log."));
}
function again(ms) { clearTimeout(timer); timer = setTimeout(() => { /* Never redraw under somebody who's typing */ if (!document.hidden && !document.activeElement?.matches("input, select")) route(); else again(ms); }, ms); }
async function route() {
  clearTimeout(timer);
  const [name, id] = location.hash.replace(/^#\/?/, "").split("?")[0].split("/");
  try {
    if (me.needsClaim) return claim();
    if (!me.signedIn) return signIn();
    if (me.needsMfa) return mfaPage();
    if (!me.ready) { if (me.who.role !== "admin") return shell("", h("section", { class: "card" }, h("h1", {}, "Not Set Up Yet"), h("p", {}, "An admin needs to finish setup."))); return await setup(name === "setup" ? Math.min(8, Math.max(3, +id || 3)) : 3); }
    document.title = `${name ? name[0].toUpperCase() + name.slice(1) : "Overview"} | Skyvault`;
    await ({ drives: drivesPage, history, restore: restorePage, cold: coldPage, alerts: alertsPage, settings: settingsPage, help, run: () => runPage(+id) }[name] ?? overview)();
  } catch (e) {
    if (e.code === "sign_in" || e.code === "mfa_needed") return boot();
    shell(name, h("section", { class: "card" }, h("h1", {}, "That Didn't Load"), h("p", {}, e.message), h("button", { class: "btn primary", onclick: route }, "Try Again")));
    if (e.code === "offline") again(10000);
  }
}
async function boot() { try { me = await api("GET", "/me"); } catch (e) { me = { signedIn: true, ready: false, who: { role: "viewer", door: "" } }; return shell("", h("section", { class: "card" }, h("h1", {}, "That Didn't Load"), h("p", {}, e.message), h("button", { class: "btn primary", onclick: boot }, "Try Again"))); } await route(); }
window.addEventListener("hashchange", () => { window.scrollTo(0, 0); route(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
boot();
