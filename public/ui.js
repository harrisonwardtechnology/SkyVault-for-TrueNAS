// Small helpers. Everything on the page is built with text nodes, so a file name can never become markup.
const NS = "http://www.w3.org/2000/svg";
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else if (k === "class") el.className = v; else if (k === "value") el.value = v; else if (k === "checked") el.checked = v; else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat(9).filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
export function s(tag, props = {}, ...kids) { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(props)) el.setAttribute(k, v); el.append(...kids); return el; }
// Lucide icons (ISC license)
const ICONS = {
  shield: ["M20 13c0 5-3.5 7.500-7.660 8.950a1 1 0 0 1-.67-.01C7.500 20.500 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.500-1.200 6.240-2.720a1.170 1.170 0 0 1 1.520 0C14.510 3.810 17 5 19 5a1 1 0 0 1 1 1z", "m9 12 2 2 4-4"],
  drive: ["M22 12H2", "M5.450 5.110 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.450-6.890A2 2 0 0 0 16.760 4H7.240a2 2 0 0 0-1.790 1.110z", "M6 16h.01", "M10 16h.01"],
  cloud: ["M17.500 19H9a7 7 0 1 1 6.710-9h1.790a4.500 4.500 0 1 1 0 9Z"],
  lock: ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 10 0v4"],
  bell: ["M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9", "M10.300 21a1.940 1.940 0 0 0 3.400 0"],
  play: ["m6 3 14 9-14 9V3z"], clock: ["M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z", "M12 6v6l4 2"],
};
export const icon = (n) => s("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" }, ...ICONS[n].map((d) => s("path", { d })));
export function ring(percent, tone, text) {
  const c = 2 * Math.PI * 52;
  return s("svg", { viewBox: "0 0 120 120", role: "img", "aria-label": `${text}` },
    s("circle", { class: "track", cx: 60, cy: 60, r: 52, fill: "none", "stroke-width": 10 }),
    s("circle", { class: `arc ${tone}`, cx: 60, cy: 60, r: 52, fill: "none", "stroke-width": 10, "stroke-linecap": "round", "stroke-dasharray": `${(c * Math.max(0, Math.min(100, percent))) / 100} ${c}`, transform: "rotate(-90 60 60)" }),
    s("text", { class: "ringtext", x: 60, y: 69 }, text));
}
export const meter = (percent) => h("div", { class: "meter" }, s("svg", { viewBox: "0 0 100 10", preserveAspectRatio: "none", role: "img", "aria-label": `${percent} percent full` }, s("rect", { x: 0, y: 0, height: 10, width: percent, class: percent >= 80 ? "danger" : "" })));
export function size(n) { const u = ["bytes", "KB", "MB", "GB", "TB", "PB"]; let i = 0; while (n >= 1000 && i < 5) { n /= 1000; i++; } return `${n.toLocaleString("en-US", { maximumFractionDigits: i > 2 ? 1 : 0 })} ${u[i]}`; }
export const count = (n) => Number(n).toLocaleString("en-US");
export const when = (t) => (t ? new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Not Yet");
export function span(sec) { if (sec === null || sec === undefined) return "Working It Out"; if (sec < 60) return "Under a Minute"; const d = Math.floor(sec / 86400), hr = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60); return d ? `${d} d ${hr} hr` : hr ? `${hr} hr ${m} min` : `${m} min`; }
const SAY = {
  invalid: "Something needs a fix.", wrong_code: "That setup code didn't match. Copy it from the app's log.", wrong_sign_in: "That email or password didn't match.", wrong_code_app: "That code didn't work. Check the time on your phone, wait for the next code, and try again.", passkey_refused: "That passkey didn't work.", mfa_needed: "Set up your authenticator first.", no_copy_running: "There's no copy running right now.", drill_not_now: "A drill needs one finished backup first, and only one can run at a time.", nothing_held: "That's already taken care of.", not_found: "That isn't there anymore.", sign_in: "Please sign in again.",
  storage_not_writable: "Skyvault can't write to the backup dataset. Give the apps user (568) full control of it, then try again.", shade_needed: "Connect Shade first.", key_needed: "Paste your Shade API key.",
  admins_only: "Your account can look, not change things.", nothing_to_run: "There's nothing to run right now.", would_lock_you_out: "Add your own email to the admin list first.", sign_in_with_cloudflare: "Sign in through Cloudflare to continue.",
};
export const REASON = {
  key_refused: "Shade didn't accept the API key.", drive_not_found: "Shade couldn't find that drive or folder. Check the drive ID.", rate_limited: "Shade asked us to slow down.", network: "Skyvault couldn't reach Shade.", disk_full: "Backup storage is too full.",
  permission: "Skyvault isn't allowed to write to the dataset.", target_missing: "The backup dataset isn't there. It may be locked.", stalled: "The copy got stuck and was restarted.", retune: "Restarted with a new number of files at once.", person: "Stopped by a person.", other: "rclone reported a problem.",
};
export async function api(method, path, body) {
  let r;
  try { r = await fetch("/api/v1" + path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }); } catch { throw Object.assign(new Error("Can't reach Skyvault. Check that the app is running."), { code: "offline" }); }
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  const e = j.error ?? {};
  const names = (e.fields ?? []).map((f) => f.replace(/([A-Z])/g, " $1").toLowerCase()).join(", ");
  throw Object.assign(new Error(e.code === "wait" ? `Too many tries. Wait ${e.seconds} seconds.` : (SAY[e.code] ?? "Something went wrong on our side. Try again.") + (names ? ` Check: ${names}.` : "")), { code: e.code });
}
