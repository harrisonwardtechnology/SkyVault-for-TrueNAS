import { createECDH, createPrivateKey, createSign, hkdfSync, randomBytes, createCipheriv } from "node:crypto";
import { allowedPushEndpoint } from "./push-hosts.ts";

// Web Push with VAPID, written on Node's own crypto: RFC 8291 (aes128gcm message encryption) and RFC 8292 (VAPID).
// This is the one place Skyvault sends a message to a push service, and the one place it uses the POST method.
// It sends only to the push services in the allow list, never follows a redirect, and gives up after 10 seconds.
// Nothing it receives is kept except the status code.

export type Vapid = { subject: string; publicKey: string; privateKey: string }; // keys are base64url: public is 65 bytes, private is 32
export type Target = { endpoint: string; p256dh: string; auth: string };
export type Outcome = "accepted" | "failed" | "expired" | "dry_run";
export type HttpFn = typeof fetch;
export type SendOptions = { http?: HttpFn; dryRun?: boolean; now?: () => number; ttl?: number; urgency?: "very-low" | "low" | "normal" | "high" };
export type Built = { url: string; headers: Record<string, string>; body: Buffer };

const b64 = (b: Buffer) => b.toString("base64url");

// The private key must belong to the public key. Checked once at start-up.
export function vapidPairOk(v: Vapid): boolean {
  try {
    const pub = Buffer.from(v.publicKey, "base64url");
    const priv = Buffer.from(v.privateKey, "base64url");
    if (pub.length !== 65 || pub[0] !== 4 || priv.length !== 32) return false;
    const e = createECDH("prime256v1");
    e.setPrivateKey(priv);
    return e.getPublicKey().equals(pub);
  } catch {
    return false;
  }
}

function vapidHeader(v: Vapid, endpoint: string, nowMs: number): string {
  const pub = Buffer.from(v.publicKey, "base64url");
  const key = createPrivateKey({ key: { kty: "EC", crv: "P-256", x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33, 65)), d: v.privateKey }, format: "jwk" });
  const head = b64(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: v.subject })));
  const sig = createSign("SHA256").update(`${head}.${claims}`).sign({ key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${claims}.${b64(sig)}, k=${v.publicKey}`;
}

// RFC 8291: one record, so the body is small. The payload is JSON of fixed words and at most one alert ID.
export function encryptPayload(target: Target, plain: Buffer): Buffer {
  const ua = Buffer.from(target.p256dh, "base64url");
  const auth = Buffer.from(target.auth, "base64url");
  const ecdh = createECDH("prime256v1");
  const asPublic = ecdh.generateKeys();
  const secret = ecdh.computeSecret(ua);
  const salt = randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), ua, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", secret, auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const c = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([plain, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

export function buildRequest(target: Target, payload: unknown, vapid: Vapid, opts: SendOptions = {}): Built {
  const plain = Buffer.from(JSON.stringify(payload), "utf8");
  if (plain.length > 1000) throw new Error("payload_too_large");
  return {
    url: target.endpoint,
    headers: {
      Authorization: vapidHeader(vapid, target.endpoint, (opts.now ?? Date.now)()),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(opts.ttl ?? 86400),
      Urgency: opts.urgency ?? "normal",
    },
    body: encryptPayload(target, plain),
  };
}

// Never throws. The answer is one fixed word.
export async function sendWebPush(target: Target, payload: unknown, vapid: Vapid, opts: SendOptions = {}): Promise<{ outcome: Outcome; status?: number }> {
  if (!allowedPushEndpoint(target.endpoint)) return { outcome: "failed" };
  let built: Built;
  try {
    built = buildRequest(target, payload, vapid, opts);
  } catch {
    return { outcome: "failed" };
  }
  if (opts.dryRun) return { outcome: "dry_run" };
  try {
    const res = await (opts.http ?? fetch)(built.url, { method: "POST", headers: built.headers, body: new Uint8Array(built.body), redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (res.status >= 200 && res.status < 300) return { outcome: "accepted", status: res.status };
    // 404 and 410 mean the device is gone for good. Anything else may pass.
    if (res.status === 404 || res.status === 410) return { outcome: "expired", status: res.status };
    return { outcome: "failed", status: res.status };
  } catch {
    return { outcome: "failed" };
  }
}
