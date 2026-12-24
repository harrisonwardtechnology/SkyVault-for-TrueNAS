import { opendir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// The Rename Guard. It lists Shade (names, sizes, dates only), walks the local copy, and works out what a copy would do.
// A file that's new in Shade, with the same name and size as one that just vanished from Shade, was most likely moved or renamed.

export type Listed = { size: number; time: number };
export type Survey = { fresh: string[]; changed: string[]; gone: number; moved: { from: string; to: string; size: number; time: number }[]; movedBytes: number };

// rclone lsf --format tsp gives "2026-12-21 18:00:00;12345;folder/clip.mov"
export function parseListing(line: string): { path: string; at: Listed } | null {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d);(-?\d+);(.+)$/.exec(line);
  if (!m) return null;
  const n = m.slice(1, 8).map(Number);
  return { path: m[8], at: { time: new Date(n[0], n[1] - 1, n[2], n[3], n[4], n[5]).getTime(), size: n[6] } };
}
async function* walk(root: string, sub = ""): AsyncGenerator<string> {
  let dir; try { dir = await opendir(join(root, sub)); } catch { return; }
  for await (const e of dir) {
    const p = sub ? `${sub}/${e.name}` : e.name;
    if (e.isDirectory()) yield* walk(root, p); else if (e.isFile()) yield p;
  }
}
export async function survey(shade: Map<string, Listed>, local: string, busy: () => void = () => {}): Promise<Survey> {
  const here = new Set<string>(), changed: string[] = [], gone: { path: string; size: number }[] = [];
  for await (const p of walk(local)) {
    if (p.endsWith(".partial")) continue; // rclone's own half-finished files
    here.add(p); busy();
    const s = shade.get(p), size = (await stat(join(local, p))).size;
    if (!s) gone.push({ path: p, size }); else if (s.size >= 0 && s.size !== size) changed.push(p);
  }
  let fresh = [...shade.keys()].filter((p) => !here.has(p)), left = gone;
  const moved: Survey["moved"] = [];
  // First match on folder, name and size. Then on name and size alone. Only when there's exactly one of each, so two clips can't get mixed up.
  for (const keyOf of [(p: string, n: number) => `${basename(dirname(p))}/${basename(p)}\0${n}`, (p: string, n: number) => `${basename(p)}\0${n}`]) {
    const a = new Map<string, string[]>(), b = new Map<string, string[]>();
    const add = (m: Map<string, string[]>, k: string, p: string) => { const l = m.get(k); if (l) l.push(p); else m.set(k, [p]); };
    for (const p of fresh) { const n = shade.get(p)!.size; if (n > 0) add(a, keyOf(p, n), p); }
    for (const g of left) if (g.size > 0) add(b, keyOf(g.path, g.size), g.path);
    const to = new Set<string>(), from = new Set<string>();
    for (const [k, l] of a) { const o = b.get(k); if (l.length === 1 && o?.length === 1) { to.add(l[0]); from.add(o[0]); moved.push({ from: o[0], to: l[0], ...shade.get(l[0])! }); } }
    fresh = fresh.filter((p) => !to.has(p)); left = left.filter((g) => !from.has(g.path));
  }
  return { fresh, changed, gone: left.length, moved, movedBytes: moved.reduce((n, m) => n + m.size, 0) };
}
