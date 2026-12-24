// Only the big push services.
const EXACT = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);
const SUFFIXES = [".push.services.mozilla.com", ".notify.windows.com", ".push.apple.com"];

export function allowedPushEndpoint(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password || u.port || u.hash) return false;
    const h = u.hostname.toLowerCase();
    return EXACT.has(h) || SUFFIXES.some((s) => h.endsWith(s) && h.length > s.length);
  } catch {
    return false;
  }
}
