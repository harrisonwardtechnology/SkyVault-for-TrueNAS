import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Db } from "./db.ts";

// Keys and passwords are sealed with AES-256-GCM before they touch the database. The key lives in its own file (mode 0600).
// The name of the secret is part of the seal, so a value copied onto another row won't open.

export function loadMasterKey(file: string): Buffer {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(32).toString("base64") + "\n", { mode: 0o600, flag: "wx" });
  }
  const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  if (key.length !== 32) throw new Error("The key file is damaged. Restore it from your copy.");
  return key;
}

export function seal(key: Buffer, name: string, value: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return "v1." + Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}
export function unseal(key: Buffer, name: string, sealed: string): string {
  const raw = Buffer.from(sealed.slice(3), "base64url");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAAD(Buffer.from(name));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}

export type SecretName = "shade_key" | "smtp2go_key" | "twilio_secret" | "kuma_url" | "vapid_private" | "relay_secret" | "totp" | "totp_new";
export type Vault = ReturnType<typeof createVault>;
export function createVault(db: Db, key: Buffer) {
  return {
    key,
    get(name: SecretName): string | null {
      const r = db.one("SELECT sealed FROM secrets WHERE key=?", name);
      return r && r.sealed ? unseal(key, name, r.sealed) : null;
    },
    // An empty value clears the secret.
    set(name: SecretName, value: string) {
      db.run("INSERT INTO secrets(key,sealed) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET sealed=excluded.sealed", name, value ? seal(key, name, value) : "");
    },
    has: (name: SecretName) => !!db.one("SELECT 1 FROM secrets WHERE key=? AND sealed<>''", name),
  };
}
