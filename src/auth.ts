import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { decodeJwt } from "jose";
import type { Db } from "./db.ts";
import type { Mfa } from "./mfa.ts";
import { getAccess } from "./settings.ts";
import { createVerifier, tokenFrom, type Verifier } from "./access.ts";

// Two doors, checked on every request:
//   LAN door (HTTPS, port 8443): one local owner account, made with the setup code from the app's log.
//     Password plus an authenticator code, or a passkey.
//   Tunnel door (port 8080, never published): Cloudflare Access only. It refuses everybody until Access is filled in.

export type Who = { actor: string; role: "admin" | "viewer"; door: "lan" | "access" };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const hashPassword = (pw: string, salt: Buffer) => scryptSync(pw.normalize("NFKC"), salt, 32, { N: 1 << 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);
const HOURS_12 = 12 * 3_600_000;

export type Auth = ReturnType<typeof createAuth>;
export function createAuth(db: Db, mfa: Mfa, say: (s: string) => void, now: () => number = Date.now, makeVerifier: typeof createVerifier = createVerifier) {
  let code = "", codeMisses = 0, misses = 0, lockedUntil = 0, cached: { id: string; verify: Verifier } | null = null;
  const waiting = new Map<string, { user: string; until: number }>(); // Password was right, second step still to come
  type Owner = { user: string; salt: string; hash: string };
  const owner = () => db.get<Owner | null>("owner", null);
  const needsClaim = () => !owner() || db.get("reclaim", false);

  function miss() {
    if (++misses >= 5) lockedUntil = now() + Math.min(15, 2 ** (misses - 5)) * 60_000;
    db.audit("anonymous", "signin.refused");
  }
  function newCode() {
    const letters = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    code = Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join("")).join("-");
    codeMisses = 0;
    say(`\n  ==============================================\n   Skyvault setup code:  ${code}\n   Open https://YOUR-TRUENAS:8443 and enter it.\n  ==============================================\n`);
  }
  function session(actor: string): string {
    const token = randomBytes(32).toString("base64url");
    db.run("INSERT INTO sessions(hash,actor,expires_at) VALUES(?,?,?)", sha(token), actor, now() + HOURS_12);
    return token;
  }
  return {
    needsClaim, newCode,
    claim(given: string, user: string, password: string): string | null {
      if (!needsClaim()) return null;
      if (!code) newCode();
      const clean = given.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!same(Buffer.from(sha(clean)), Buffer.from(sha(code.replaceAll("-", ""))))) { if (++codeMisses >= 10) newCode(); return null; }
      const salt = randomBytes(16);
      db.set("owner", { user, salt: salt.toString("base64"), hash: hashPassword(password, salt).toString("base64") });
      db.set("reclaim", false);
      mfa.reset(); misses = 0; lockedUntil = 0; waiting.clear();
      db.run("UPDATE sessions SET ended_at=? WHERE ended_at IS NULL", now());
      code = "";
      db.audit(user, "owner.created");
      return session(user);
    },
    // Wrong tries slow this one account down. Nothing is limited by network address.
    signIn(user: string, password: string): { token: string } | { step: string } | { wait: number } | null {
      if (now() < lockedUntil) return { wait: Math.ceil((lockedUntil - now()) / 1000) };
      const o = owner();
      const good = !!o && same(hashPassword(password, Buffer.from(o.salt, "base64")), Buffer.from(o.hash, "base64")) && user.toLowerCase() === o.user.toLowerCase();
      if (!good) {
        miss();
        return null;
      }
      if (mfa.enrolled()) {
        const step = randomBytes(24).toString("base64url");
        for (const [k, v] of waiting) if (v.until < now()) waiting.delete(k);
        waiting.set(step, { user: o!.user, until: now() + 5 * 60_000 });
        return { step };
      }
      misses = 0;
      db.audit(o!.user, "signin");
      return { token: session(o!.user) };
    },
    // Wrong codes count toward the same slow-down as wrong passwords.
    secondStep(step: string, code: string): { token: string } | { wait: number } | null {
      if (now() < lockedUntil) return { wait: Math.ceil((lockedUntil - now()) / 1000) };
      const w = waiting.get(step);
      if (!w || w.until < now()) return null;
      if (!mfa.check(code)) { miss(); return null; }
      waiting.delete(step); misses = 0;
      db.audit(w.user, "signin");
      return { token: session(w.user) };
    },
    async passkey(response: unknown, host: string, origin: string): Promise<string | null> {
      const o = owner();
      if (!o || needsClaim() || !(await mfa.signIn(response, host, origin))) return null;
      db.audit(o.user, "signin", "passkey");
      return session(o.user);
    },
    signOut(token: string) { db.run("UPDATE sessions SET ended_at=? WHERE hash=?", now(), sha(token)); },
    fromCookie(token: string | undefined): Who | null {
      if (!token) return null;
      const s = db.one("SELECT actor FROM sessions WHERE hash=? AND ended_at IS NULL AND expires_at>?", sha(token), now());
      return s ? { actor: s.actor, role: "admin", door: "lan" } : null;
    },
    async fromAccess(headers: Headers): Promise<Who | null> {
      const a = getAccess(db);
      if (!a.teamDomain || !a.aud) return null;
      const id = `${a.teamDomain}|${a.aud}`;
      if (cached?.id !== id) cached = { id, verify: makeVerifier({ teamDomain: a.teamDomain, audPortal: a.aud } as Parameters<typeof createVerifier>[0]) };
      const token = tokenFrom(headers);
      const r = await cached.verify(token);
      if (!r.ok) return null;
      const email = decodeJwt(token!).email; // Already verified above
      if (typeof email !== "string") return null;
      return { actor: email.toLowerCase(), role: a.admins.includes(email.toLowerCase()) ? "admin" : "viewer", door: "access" };
    },
  };
}
