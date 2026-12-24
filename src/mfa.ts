import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import type { Db } from "./db.ts";
import type { Vault } from "./seal.ts";

// The second factor for the office (LAN) door: an authenticator app (RFC 6238), recovery codes, and passkeys where the browser allows them.
// Browsers only allow passkeys on a name with a trusted certificate, never on a plain address like 10.0.0.5. So the app code is always set up.

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(b: Buffer): string {
  let bits = 0, v = 0, out = "";
  for (const x of b) { v = (v << 8) | x; bits += 8; while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } v &= (1 << bits) - 1; }
  return bits ? out + B32[(v << (5 - bits)) & 31] : out;
}
function unbase32(s: string): Buffer {
  let bits = 0, v = 0; const out: number[] = [];
  for (const c of s) { v = (v << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } v &= (1 << bits) - 1; }
  return Buffer.from(out);
}
export function totpAt(secret: string, step: number): string {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", unbase32(secret)).update(c).digest(), o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const eq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export type Mfa = ReturnType<typeof createMfa>;
export function createMfa(db: Db, vault: Vault, now: () => number = Date.now) {
  const challenges = new Map<string, { until: number; use: "add" | "signin" }>();
  const issue = (challenge: string, use: "add" | "signin") => { for (const [k, v] of challenges) if (v.until < now()) challenges.delete(k); if (challenges.size > 500) challenges.clear(); challenges.set(challenge, { until: now() + 5 * 60_000, use }); };
  // Each challenge works once.
  const spend = (use: "add" | "signin") => (given: string) => { const c = challenges.get(given); challenges.delete(given); return !!c && c.use === use && c.until >= now(); };

  // A code works once: the time step has to be newer than the last one used.
  function appCode(secret: string | null, code: string): boolean {
    if (!secret || !/^\d{6}$/.test(code)) return false;
    const step = Math.floor(now() / 30_000), last = db.get("totpStep", 0);
    for (const s of [step - 1, step, step + 1]) if (s > last && eq(totpAt(secret, s), code)) { db.set("totpStep", s); return true; }
    return false;
  }
  function recovery(code: string): boolean {
    const clean = sha(code.toUpperCase().replace(/[^A-Z0-9]/g, "")), list = db.get<string[]>("recovery", []);
    if (!list.includes(clean)) return false;
    db.set("recovery", list.filter((x) => x !== clean));
    return true;
  }
  const enrolled = () => vault.has("totp");
  return {
    enrolled,
    check: (code: string) => appCode(vault.get("totp"), code.replace(/\s/g, "")) || (code.replace(/[^A-Za-z0-9]/g, "").length === 10 && recovery(code)),
    recoveryLeft: () => db.get<string[]>("recovery", []).length,
    begin(user: string) {
      const secret = base32(randomBytes(20));
      vault.set("totp_new", secret);
      return { secret, uri: `otpauth://totp/Skyvault:${encodeURIComponent(user)}?secret=${secret}&issuer=Skyvault` };
    },
    confirm(code: string): string[] | null {
      db.set("totpStep", 0);
      const next = vault.get("totp_new");
      if (!appCode(next, code.replace(/\s/g, ""))) return null;
      vault.set("totp", next!); vault.set("totp_new", "");
      const letters = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
      const codes = Array.from({ length: 8 }, () => Array.from({ length: 10 }, () => letters[randomInt(letters.length)]).join(""));
      db.set("recovery", codes.map(sha));
      return codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`);
    },
    // Used when a new owner claims the app. Everything from the old owner stops working.
    reset() {
      vault.set("totp", ""); vault.set("totp_new", ""); db.set("recovery", []); db.set("totpStep", 0);
      db.run("UPDATE passkeys SET removed_at=? WHERE removed_at IS NULL", now());
    },

    passkeys: () => db.all("SELECT id, name, rp_id host, created_at createdAt FROM passkeys WHERE removed_at IS NULL ORDER BY id"),
    removePasskey: (id: number) => db.run("UPDATE passkeys SET removed_at=? WHERE id=? AND removed_at IS NULL", now(), id).changes > 0,
    async addOptions(user: string, host: string) {
      const have = db.all("SELECT cred_id FROM passkeys WHERE removed_at IS NULL AND rp_id=?", host);
      const o = await generateRegistrationOptions({ rpName: "Skyvault", rpID: host, userName: user, attestationType: "none", excludeCredentials: have.map((c) => ({ id: c.cred_id })), authenticatorSelection: { residentKey: "required", userVerification: "required" } });
      issue(o.challenge, "add");
      return o;
    },
    async add(response: any, host: string, origin: string, name: string): Promise<boolean> {
      try {
        const v = await verifyRegistrationResponse({ response, expectedChallenge: spend("add"), expectedOrigin: origin, expectedRPID: host, requireUserVerification: true });
        if (!v.verified || !v.registrationInfo) return false;
        const c = v.registrationInfo.credential;
        db.run("INSERT INTO passkeys(cred_id,rp_id,public_key,counter,name,created_at) VALUES(?,?,?,?,?,?)", c.id, host, Buffer.from(c.publicKey).toString("base64"), c.counter, name, now());
        return true;
      } catch { return false; }
    },
    async signInOptions(host: string) {
      const o = await generateAuthenticationOptions({ rpID: host, userVerification: "required" });
      issue(o.challenge, "signin");
      return o;
    },
    async signIn(response: any, host: string, origin: string): Promise<boolean> {
      const c = db.one("SELECT * FROM passkeys WHERE cred_id=? AND rp_id=? AND removed_at IS NULL", String(response?.id ?? ""), host);
      if (!c) return false;
      try {
        const v = await verifyAuthenticationResponse({ response, expectedChallenge: spend("signin"), expectedOrigin: origin, expectedRPID: host, requireUserVerification: true, credential: { id: c.cred_id, publicKey: new Uint8Array(Buffer.from(c.public_key, "base64")), counter: c.counter } });
        if (v.verified) db.run("UPDATE passkeys SET counter=? WHERE id=?", v.authenticationInfo.newCounter, c.id);
        return v.verified;
      } catch { return false; }
    },
  };
}
