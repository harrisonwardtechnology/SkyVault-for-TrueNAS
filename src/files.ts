import { createReadStream } from "node:fs";
import { lstat, opendir, readdir, realpath } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import type { Db } from "./db.ts";

// The Restore page: look through the backup, find a file, find its older versions, download it. Read only.
// File names travel in request bodies and one-time links, never in a web address, so they don't land in anybody's logs.

export type Item = { name: string; path: string; folder: boolean; size: number; changedAt: number };
type Link = { file: string; name: string; actor: string; until: number };
const PER = 15;

export type Files = ReturnType<typeof createFiles>;
export function createFiles(db: Db, backup: string, now: () => number = Date.now) {
  const links = new Map<string, Link>();
  // Every path has to stay inside "drives" or "versions", with no links along the way.
  async function safe(path: string): Promise<string | null> {
    const parts = path.split("/").filter(Boolean);
    if (path.length > 4000 || path.includes("\0") || parts.some((p) => p === "." || p === "..") || !["drives", "versions"].includes(parts[0])) return null;
    try {
      const root = await realpath(backup), full = join(root, ...parts);
      return (await realpath(full)) === full ? full : null;
    } catch { return null; }
  }
  async function describe(path: string): Promise<Item | null> {
    const full = await safe(path);
    if (!full) return null;
    const s = await lstat(full);
    return s.isFile() || s.isDirectory() ? { name: basename(path), path, folder: s.isDirectory(), size: s.isFile() ? s.size : 0, changedAt: s.mtimeMs } : null;
  }
  const cut = async (paths: string[], page: number) => {
    const pages = Math.max(1, Math.ceil(paths.length / PER)), p = Math.min(Math.max(1, page), pages);
    return { page: p, pages, total: paths.length, items: (await Promise.all(paths.slice((p - 1) * PER, p * PER).map(describe))).filter((x): x is Item => !!x) };
  };
  return {
    async list(path: string, page: number) {
      const full = await safe(path);
      if (!full) return null;
      const e = (await readdir(full, { withFileTypes: true }).catch(() => [])).filter((x) => x.isDirectory() || x.isFile());
      const order = new Intl.Collator("en-US", { numeric: true });
      e.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || order.compare(a.name, b.name));
      return cut(e.map((x) => `${path.replace(/\/+$/, "")}/${x.name}`), page);
    },
    // Looks through folder names and file names. Gives up after 20 seconds or 150 hits, and says so.
    async search(path: string, words: string, page: number) {
      const root = await safe(path);
      if (!root) return null;
      const want = words.toLowerCase().split(/\s+/).filter(Boolean), hits: string[] = [], until = Date.now() + 20_000;
      let short = false;
      const queue = [path.replace(/\/+$/, "")];
      while (queue.length && !short) {
        const at = queue.shift()!, full = await safe(at);
        if (!full) continue;
        for await (const e of await opendir(full)) {
          if (!e.isDirectory() && !e.isFile()) continue;
          const p = `${at}/${e.name}`, name = e.name.toLowerCase();
          if (want.every((w) => name.includes(w))) hits.push(p);
          if (e.isDirectory()) queue.push(p);
          if (hits.length >= 150 || Date.now() > until) { short = true; break; }
        }
      }
      hits.sort(new Intl.Collator("en-US", { numeric: true }).compare);
      return { ...(await cut(hits, page)), short };
    },
    // drives/main/October/a.mov also lives at versions/main/<date>/October/a.mov each time it was replaced.
    async older(path: string, page: number) {
      const m = /^drives\/([^/]+)\/(.+)$/.exec(path);
      if (!m || !(await safe(`versions/${m[1]}`))) return { page: 1, pages: 1, total: 0, items: [] };
      const days = (await readdir(join(backup, "versions", m[1]))).sort().reverse(), found: string[] = [];
      for (const d of days) { const p = `versions/${m[1]}/${d}/${m[2]}`; if (await safe(p)) found.push(p); }
      return cut(found, page);
    },
    async link(path: string, actor: string): Promise<string | null> {
      const it = await describe(path);
      if (!it || it.folder) return null;
      for (const [k, v] of links) if (v.until < now()) links.delete(k);
      const token = randomBytes(24).toString("base64url");
      links.set(token, { file: (await safe(path))!, name: it.name, actor, until: now() + 10 * 60_000 });
      db.audit(actor, "file.downloaded", `file ${createHash("sha256").update(path).digest("hex").slice(0, 16)}, ${it.size} bytes`);
      return token;
    },
    async send(token: string, actor: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const l = links.get(token);
      if (!l || l.actor !== actor || l.until < now()) return false;
      const size = (await lstat(l.file)).size;
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? ""), from = m ? Number(m[1]) : 0, to = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (m && (from >= size || from > to)) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); res.end(); return true; }
      if (m) l.until = Math.max(l.until, now() + 10 * 60_000); // A big download that's still going can pick up again
      res.writeHead(m ? 206 : 200, {
        "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "Accept-Ranges": "bytes", "Content-Length": size ? to - from + 1 : 0,
        "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(l.name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())}`,
        ...(m ? { "Content-Range": `bytes ${from}-${to}/${size}` } : {}),
      });
      if (!size) { res.end(); return true; }
      const s = createReadStream(l.file, { start: from, end: to });
      s.on("error", () => res.destroy()); res.on("close", () => s.destroy());
      s.pipe(res);
      return true;
    },
  };
}
