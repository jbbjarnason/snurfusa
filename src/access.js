// Who is logged in, from Cloudflare Access. Web-standard APIs only (WebCrypto).
//
// Access puts a signed JWT on every request it lets through: the
// Cf-Access-Jwt-Assertion header, and the CF_Authorization cookie. Pages
// Functions don't get Cf-Access-Authenticated-User-Email, so the token is
// what we read. It is verified (RS256) against the team's public keys.

export const ACCESS_TEAM = "https://square-breeze-cb87.cloudflareaccess.com";
const CERTS_URL = `${ACCESS_TEAM}/cdn-cgi/access/certs`;
const REFETCH_MS = 60_000; // an unknown key id refetches the certs at most once a minute

export class AccessError extends Error {}

// kid -> CryptoKey, kept for the life of the isolate.
let keys = new Map();
let fetchedAt = 0;
export function resetAccessKeys() {
  keys = new Map();
  fetchedAt = 0;
}

const b64url = (s) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const jsonPart = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

async function keyFor(kid, fetchImpl) {
  if (keys.has(kid)) return keys.get(kid);
  if (Date.now() - fetchedAt < REFETCH_MS && fetchedAt) return null;
  fetchedAt = Date.now();
  const res = await fetchImpl(CERTS_URL);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  const next = new Map();
  for (const jwk of (await res.json()).keys || []) {
    if (jwk.kty !== "RSA" || !jwk.kid) continue;
    next.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  keys = next;
  return keys.get(kid) || null;
}

function cookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** Verify an Access JWT; returns its payload or throws AccessError. */
export async function verifyAccessJwt(token, { aud, fetchImpl = fetch, now = Date.now() } = {}) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AccessError("malformed token");
  let header, payload;
  try {
    header = jsonPart(parts[0]);
    payload = jsonPart(parts[1]);
  } catch {
    throw new AccessError("malformed token");
  }
  if (header.alg !== "RS256") throw new AccessError("unexpected alg");
  const key = await keyFor(header.kid, fetchImpl);
  if (!key) throw new AccessError("unknown key");
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new AccessError("bad signature");
  const t = now / 1000;
  if (typeof payload.exp !== "number" || payload.exp <= t) throw new AccessError("expired");
  if (typeof payload.nbf === "number" && payload.nbf > t + 60) throw new AccessError("not yet valid");
  if (payload.iss !== ACCESS_TEAM) throw new AccessError("wrong issuer");
  if (aud) {
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) throw new AccessError("wrong audience");
  }
  return payload;
}

/**
 * The login email of a request, lowercased; null when the request carries no
 * Access data at all (local dev). Throws AccessError for a bad token.
 * The Cf-Access-Authenticated-User-Email header wins when Access sets it.
 */
export async function accessEmail(request, opts = {}) {
  const header = (request.headers.get("cf-access-authenticated-user-email") || "").trim().toLowerCase();
  if (header) return header;
  const token = request.headers.get("cf-access-jwt-assertion") || cookie(request, "CF_Authorization");
  if (!token) return null;
  const payload = await verifyAccessJwt(token, opts);
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email) throw new AccessError("token has no email");
  return email;
}
