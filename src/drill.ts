import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, rmdirSync, unlinkSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

// The restore drill: really restore a few files to a scratch folder, so rclone can compare them byte for byte with Shade.
// The scratch folder is the only place in Skyvault where files get removed. It holds nothing but drill copies.

export type Restored = { path: string; size: number; sha256: string };
export const scratch = (backup: string) => join(backup, "drill");

export async function restore(from: string, to: string, files: string[], signal: AbortSignal, moved: () => void): Promise<Restored[]> {
  const out: Restored[] = [];
  for (const path of files) {
    const h = createHash("sha256"); let size = 0;
    const count = new Transform({ transform(c, _e, next) { h.update(c); size += c.length; moved(); next(null, c); } });
    await mkdir(dirname(join(to, path)), { recursive: true });
    await pipeline(createReadStream(join(from, path)), count, createWriteStream(join(to, path), { flags: "wx" }), { signal });
    out.push({ path, size, sha256: h.digest("hex") });
  }
  return out;
}
// Empties the scratch folder and nothing else. Links are never followed.
export async function clean(backup: string) {
  const root = resolve(scratch(backup));
  const inside = (p: string) => { const full = resolve(p); if (!full.startsWith(root + sep)) throw new Error("outside_scratch"); return full; };
  const empty = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = inside(join(dir, e.name));
      if (e.isDirectory()) { await empty(p); rmdirSync(p); } else unlinkSync(p);
    }
  };
  await empty(root);
}
