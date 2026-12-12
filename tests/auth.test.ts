import { describe, expect, it } from "vitest";
import { api, freshIp } from "./helpers";
import { verifyGoogleIdToken } from "../src/lib/crypto";
import { googleIdentityOrThrow, requireGoogleConfigured } from "../src/routes/auth";

function base64url(input: Uint8Array | ArrayBuffer): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const enc = new TextEncoder();

async function makeGoogleToken(
  claims: Record<string, unknown>,
  options: { kid?: string; signWith?: CryptoKey } = {},
) {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const header = { alg: "RS256", kid: options.kid ?? "test-kid", typ: "JWT" };
  const headerB64 = base64url(enc.encode(JSON.stringify(header)));
  const bodyB64 = base64url(enc.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    options.signWith ?? pair.privateKey,
    enc.encode(`${headerB64}.${bodyB64}`),
  );
  return {
    token: `${headerB64}.${bodyB64}.${base64url(new Uint8Array(signature))}`,
    jwks: { keys: [{ ...publicJwk, kid: options.kid ?? "test-kid", alg: "RS256", use: "sig" }] },
  };
}

async function withJwks(jwks: unknown, run: (url: string) => Promise<void>) {
  const url = `https://jwks.test/${Math.random().toString(36).slice(2)}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const target = typeof input === "string" ? input : input.url;
    if (target === url) return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } });
    return originalFetch(input);
  }) as typeof fetch;
  try {
    await run(url);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("Google Sign-In verification", () => {
  it("accepts a correctly signed token with the right audience", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, jwks } = await makeGoogleToken({
      sub: "google-user-123",
      aud: "test-client-id.apps.googleusercontent.com",
      iss: "https://accounts.google.com",
      iat: now,
      exp: now + 600,
      email: "user@example.com",
      email_verified: true,
      name: "مستخدم",
    });
    await withJwks(jwks, async (url) => {
      const result = await verifyGoogleIdToken(token, "test-client-id.apps.googleusercontent.com", url);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.identity.sub).toBe("google-user-123");
      expect(result.identity.emailVerified).toBe(true);
    });
  });

  it("rejects a token signed by a different key", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token } = await makeGoogleToken({
      sub: "google-user-123",
      aud: "test-client-id.apps.googleusercontent.com",
      iss: "https://accounts.google.com",
      iat: now,
      exp: now + 600,
    });
    const other = await makeGoogleToken({ sub: "someone" });
    await withJwks(other.jwks, async (url) => {
      const result = await verifyGoogleIdToken(token, "test-client-id.apps.googleusercontent.com", url);
      // Same kid, different key: the key is found and the signature is what fails.
      expect(result).toEqual({ ok: false, reason: "bad_signature" });
    });
  });

  it("rejects the right signature with the wrong audience", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, jwks } = await makeGoogleToken({
      sub: "google-user-123",
      aud: "some-other-app.apps.googleusercontent.com",
      iss: "https://accounts.google.com",
      iat: now,
      exp: now + 600,
    });
    await withJwks(jwks, async (url) => {
      const result = await verifyGoogleIdToken(token, "test-client-id.apps.googleusercontent.com", url);
      expect(result).toEqual({ ok: false, reason: "audience_mismatch" });
    });
  });

  it("rejects an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, jwks } = await makeGoogleToken({
      sub: "google-user-123",
      aud: "test-client-id.apps.googleusercontent.com",
      iss: "https://accounts.google.com",
      iat: now - 3600,
      exp: now - 1800,
    });
    await withJwks(jwks, async (url) => {
      const result = await verifyGoogleIdToken(token, "test-client-id.apps.googleusercontent.com", url);
      expect(result).toEqual({ ok: false, reason: "expired" });
    });
  });

  it("names an audience mismatch rather than calling the token invalid", async () => {
    // A token minted for another app is genuine Google output. The route answers it with its own
    // code, because "Google sign-in is broken" is the wrong thing to go and debug when the real
    // cause is a client id that does not match the one this server was configured with.
    const now = Math.floor(Date.now() / 1000);
    const { token, jwks } = await makeGoogleToken({
      sub: "google-user-123",
      aud: "some-other-app.apps.googleusercontent.com",
      iss: "https://accounts.google.com",
      iat: now,
      exp: now + 600,
    });
    await withJwks(jwks, async (url) => {
      const result = await verifyGoogleIdToken(token, "test-client-id.apps.googleusercontent.com", url);
      expect(result).toEqual({ ok: false, reason: "audience_mismatch" });
    });
  });
});

describe("Google refusals on the wire", () => {
  it("answers an audience mismatch with its own code, not a generic refusal", () => {
    // The verifier reports why; this is the step that turns the reason into the answer the app
    // shows. A mismatch means the app and the server disagree about the OAuth client id, which is
    // a configuration mistake and reads like one.
    let thrown: any = null;
    try {
      googleIdentityOrThrow({ ok: false, reason: "audience_mismatch" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown?.code).toBe("google_audience_mismatch");
    expect(thrown?.status).toBe(401);
    expect(thrown?.message).toMatch(/different app/i);
  });

  it("keeps a forged or malformed token generic", () => {
    for (const reason of ["bad_signature", "malformed_token", "unknown_signing_key"] as const) {
      let thrown: any = null;
      try {
        googleIdentityOrThrow({ ok: false, reason });
      } catch (error) {
        thrown = error;
      }
      expect(thrown?.code).toBe("google_token_invalid");
      expect(thrown?.status).toBe(401);
    }
  });

  it("passes a verified identity through untouched", () => {
    const identity = googleIdentityOrThrow({
      ok: true,
      identity: { sub: "google-user-1", email: "a@example.com", emailVerified: true },
    });
    expect(identity.sub).toBe("google-user-1");
    expect(identity.emailVerified).toBe(true);
  });
});

describe("guest accounts", () => {
  it("signs an install in once, and a second call makes a different account", async () => {
    // The app calls this once per install and never retries, so what a second call does is part of
    // the contract: it creates another account, and the first one is left behind. Measured here so
    // a future change to it cannot pass unnoticed.
    const ip = freshIp();
    const device = { device_id: `guest-${Date.now()}`, device_name: "pixel", platform: "android" };
    const first = await api("/auth/anonymous", { ip, body: device });
    expect(first.status).toBe(201);
    expect(first.body.tokens?.access_token).toBeTruthy();
    expect(first.body.user?.id).toBeTruthy();
    expect(first.body.user.account_type).toBe("anonymous");

    const second = await api("/auth/anonymous", { ip, body: device });
    expect(second.status).toBe(201);
    expect(second.body.tokens?.access_token).toBeTruthy();
    expect(second.body.user.id).not.toBe(first.body.user.id);
  });

  it("counts requests in the cache, so the per-user limits still fire without a row write each", async () => {
    // The cache path as it runs in production, exercised inside one request: the suite itself counts
    // in D1 because the test runtime starts a fresh cache per request.
    const { enforceRateLimit } = await import("../src/lib/ratelimit");
    const { env } = await import("cloudflare:test");
    const cacheEnv = { ...env, RATE_LIMIT_STORE: "cache" } as any;
    const subject = `cache-subject-${Date.now()}`;
    await enforceRateLimit(cacheEnv, "probe", subject, 2, 60);
    await enforceRateLimit(cacheEnv, "probe", subject, 2, 60);
    await expect(enforceRateLimit(cacheEnv, "probe", subject, 2, 60)).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
    });
  });

  it("answers a spent database allowance with a code a client can act on, not a bare 500", async () => {
    const { storageExhausted } = await import("../src/lib/http");
    const mapped = storageExhausted(
      "D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.",
    );
    expect(mapped?.status).toBe(503);
    expect(mapped?.error.code).toBe("storage_exhausted");
    expect(Object.keys(mapped ?? {})).toEqual(["status", "error"]);
    expect(mapped?.error.retryable).toBe(true);
    expect(String(mapped?.error.retry_at)).toMatch(/T00:00:00\.000Z$/);
    // Anything else keeps the plain internal error, so a real bug is never disguised as capacity.
    expect(storageExhausted("TypeError: cannot read properties of undefined")).toBeNull();
  });
});

describe("email accounts", () => {
  it("registers, logs in, and refuses a wrong password", async () => {
    const ip = freshIp();
    const email = `user${Date.now()}@example.com`;
    const registered = await api("/auth/email/register", {
      ip,
      body: { email, password: "strong-password-1", display_name: "أحمد", device_id: "device-a" },
    });
    expect(registered.status).toBe(201);
    expect(registered.body.user.email).toBe(email);
    expect(registered.body.user.email_verified).toBe(false);

    const duplicate = await api("/auth/email/register", {
      ip,
      body: { email, password: "strong-password-1", display_name: "أحمد", device_id: "device-b" },
    });
    expect(duplicate.status).toBe(409);

    const login = await api("/auth/email/login", {
      ip,
      body: { email, password: "strong-password-1", device_id: "device-a" },
    });
    expect(login.status).toBe(200);
    expect(login.body.tokens.access_token).toBeTruthy();

    const wrong = await api("/auth/email/login", {
      ip,
      body: { email, password: "wrong-password", device_id: "device-a" },
    });
    expect(wrong.status).toBe(401);
  });

  it("never returns a password hash or salt in the profile", async () => {
    const ip = freshIp();
    const email = `secret${Date.now()}@example.com`;
    const registered = await api("/auth/email/register", {
      ip,
      body: { email, password: "strong-password-1", display_name: "أحمد", device_id: "device-a" },
    });
    const token = registered.body.tokens.access_token;
    const me = await api("/me", { token });
    expect(JSON.stringify(me.body)).not.toMatch(/password_hash|password_salt|pbkdf2/i);
  });

  it("says Google sign-in is not configured instead of rejecting every token as invalid", async () => {
    const res = await api("/auth/google", {
      ip: freshIp(),
      body: { id_token: "x".repeat(40), device_id: "device-a" },
    });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("google_sign_in_unavailable");
    expect(res.body.error.message).toMatch(/not configured/i);
    // Once a real client id is set, the guard steps aside and verification runs.
    expect(requireGoogleConfigured({ env: { GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com" } })).toBe(
      "123-abc.apps.googleusercontent.com",
    );
  });
});
