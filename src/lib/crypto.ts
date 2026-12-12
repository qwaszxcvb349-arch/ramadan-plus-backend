import { base64url, fromBase64url } from "./ids";

const enc = new TextEncoder();

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export interface JwtPayload {
  sub: string;
  did: string;
  iat: number;
  exp: number;
  /** The account's token epoch when this token was minted; a password change bumps the account's. */
  epoch?: number;
}

export async function signJwt(payload: JwtPayload, secret: string): Promise<string> {
  const header = base64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = base64url(enc.encode(JSON.stringify(payload)));
  const data = `${header}.${body}`;
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return `${data}.${base64url(new Uint8Array(sig))}`;
}

/** Returns the payload, or null when the signature or shape is invalid. Expiry is checked by the caller. */
export async function verifyJwt(token: string, secret: string): Promise<JwtPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts as [string, string, string];
  const key = await hmacKey(secret);
  const ok = await crypto.subtle.verify("HMAC", key, fromBase64url(sig), enc.encode(`${header}.${body}`));
  if (!ok) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromBase64url(body)));
    if (typeof payload?.sub !== "string" || typeof payload?.did !== "string") return null;
    if (typeof payload?.exp !== "number" || typeof payload?.iat !== "number") return null;
    return payload as JwtPayload;
  } catch {
    return null;
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashPassword(password: string, iterations: number, saltB64?: string) {
  const salt = saltB64 ? fromBase64url(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return { hash: base64url(new Uint8Array(bits)), salt: base64url(salt) };
}

export async function verifyPassword(
  password: string,
  expectedHash: string,
  saltB64: string,
  iterations: number,
): Promise<boolean> {
  const { hash } = await hashPassword(password, iterations, saltB64);
  return timingSafeEqual(hash, expectedHash);
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---- Google ID token verification -------------------------------------------
// Real signature check against Google's published JWKS, plus aud/iss/exp checks.

interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
  use?: string;
}

let jwksCache: { keys: Jwk[]; fetchedAt: number; url: string } | null = null;
const JWKS_TTL_MS = 60 * 60 * 1000;

async function loadJwks(url: string): Promise<Jwk[]> {
  const now = Date.now();
  if (jwksCache && jwksCache.url === url && now - jwksCache.fetchedAt < JWKS_TTL_MS) return jwksCache.keys;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`jwks fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys: Jwk[] };
  jwksCache = { keys: body.keys ?? [], fetchedAt: now, url };
  return jwksCache.keys;
}

export interface GoogleIdentity {
  sub: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
}

/**
 * Why a Google ID token was refused. The distinction exists for the caller, not for the log: an
 * audience mismatch means the token is genuine and belongs to another app (the app was pointed at
 * the wrong client id, or someone pasted a token from a different project), while a bad signature
 * means the token itself is not Google's. Answering both with one generic refusal is how a
 * configuration mistake gets debugged as "Google sign-in is broken".
 */
export type GoogleTokenFailure =
  | "malformed_token"
  | "unknown_signing_key"
  | "bad_signature"
  | "expired"
  | "not_yet_valid"
  | "audience_mismatch"
  | "wrong_issuer"
  | "no_subject";

export type GoogleVerification =
  | { ok: true; identity: GoogleIdentity }
  | { ok: false; reason: GoogleTokenFailure };

export async function verifyGoogleIdToken(
  idToken: string,
  audience: string,
  jwksUrl = "https://www.googleapis.com/oauth2/v3/certs",
): Promise<GoogleVerification> {
  const parts = idToken.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed_token" };
  const [headerB64, bodyB64, sigB64] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  let claims: Record<string, any>;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64url(headerB64)));
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(bodyB64)));
  } catch {
    return { ok: false, reason: "malformed_token" };
  }
  if (header.alg !== "RS256" || !header.kid) return { ok: false, reason: "malformed_token" };

  const keys = await loadJwks(jwksUrl);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return { ok: false, reason: "unknown_signing_key" };

  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    fromBase64url(sigB64),
    enc.encode(`${headerB64}.${bodyB64}`),
  );
  if (!valid) return { ok: false, reason: "bad_signature" };

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp < now - 30) return { ok: false, reason: "expired" };
  if (typeof claims.iat !== "number" || claims.iat > now + 300) return { ok: false, reason: "not_yet_valid" };
  // The audience is the client id this server was configured with. A token minted for any other
  // app is refused here, before anything is read out of it.
  if (claims.aud !== audience) return { ok: false, reason: "audience_mismatch" };
  if (claims.iss !== "accounts.google.com" && claims.iss !== "https://accounts.google.com") {
    return { ok: false, reason: "wrong_issuer" };
  }
  if (typeof claims.sub !== "string" || claims.sub.length < 5) return { ok: false, reason: "no_subject" };

  return {
    ok: true,
    identity: {
      sub: claims.sub,
      email: typeof claims.email === "string" ? claims.email : undefined,
      emailVerified: claims.email_verified === true || claims.email_verified === "true",
      name: typeof claims.name === "string" ? claims.name : undefined,
      picture: typeof claims.picture === "string" ? claims.picture : undefined,
    },
  };
}
