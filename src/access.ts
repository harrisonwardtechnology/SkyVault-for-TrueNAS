import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
export type Config = { teamDomain: string; audPortal: string; audMobile?: string | null; audMachine?: string | null };

export type Channel = "portal" | "mobile" | "machine";
export type Identity = { actor: string; channel: Channel; groups: unknown };
export type VerifyResult = { ok: true; identity: Identity } | { ok: false; reason: "missing" | "invalid" };

export type Verifier = (token: string | null) => Promise<VerifyResult>;

// Keys come from the team's certs URL. jose caches them and refetches when it meets an unknown key id.
export function remoteKeys(teamDomain: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`), {
    timeoutDuration: 3000,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  });
}

// Pulls the token out of the request: the Access header first, then the Access cookie. Never anything else.
export function tokenFrom(headers: Headers): string | null {
  const h = headers.get("cf-access-jwt-assertion");
  if (h) return h.trim();
  const cookie = headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === "CF_Authorization") return part.slice(i + 1).trim() || null;
  }
  return null;
}

// Checks signature, algorithm (RS256 only), issuer, audience and expiry. Runs on every request, nothing is remembered.
export function createVerifier(config: Config, keys: JWTVerifyGetKey = remoteKeys(config.teamDomain)): Verifier {
  const issuer = `https://${config.teamDomain}`;
  const audiences = [config.audPortal, config.audMobile, config.audMachine].filter((a): a is string => !!a);
  const channelOf = (aud: unknown): Channel | null => {
    const list = Array.isArray(aud) ? aud : [aud];
    if (list.includes(config.audPortal)) return "portal";
    if (config.audMobile && list.includes(config.audMobile)) return "mobile";
    if (config.audMachine && list.includes(config.audMachine)) return "machine";
    return null;
  };

  return async (token) => {
    if (!token) return { ok: false, reason: "missing" };
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ["RS256"],
        issuer,
        audience: audiences,
        requiredClaims: ["exp", "iat"],
        clockTolerance: 5,
      });
      const channel = channelOf(payload.aud);
      // Access sets sub for people and common_name for service tokens
      const actor = (typeof payload.sub === "string" && payload.sub) || (typeof payload.common_name === "string" && payload.common_name) || "";
      if (!channel || !actor) return { ok: false, reason: "invalid" };
      const custom = payload.custom && typeof payload.custom === "object" ? (payload.custom as Record<string, unknown>) : {};
      return { ok: true, identity: { actor, channel, groups: payload.groups ?? custom.groups } };
    } catch {
      return { ok: false, reason: "invalid" };
    }
  };
}
