import type { Env } from "../env";

/**
 * Firebase Cloud Messaging, HTTP v1, from a Worker.
 *
 * FCM v1 has no static server key (the legacy one was shut down in 2024): a request is authorised
 * with a short-lived OAuth2 access token, which is minted by signing a JWT with the service
 * account's private key and exchanging it at Google's token endpoint. That is the whole protocol,
 * and it runs here on WebCrypto, with no SDK and no dependency.
 *
 * The credential is a service-account JSON document. It is read from a Worker secret, and as a
 * fallback from KV, so the value can arrive by whichever path the person setting it up can use
 * without it being printed anywhere. It is never logged, never returned in a response, and never
 * put in an error message: the only thing that ever leaves this module is the token's last few
 * characters, which is enough to tell two phones apart and useless on its own.
 *
 * Every failure is named. "Push did not arrive" is not an answer anyone can act on; FCM itself says
 * whether the token is dead, the request was malformed, the credential was refused or Google was
 * briefly unavailable, and those are four different things to do about it.
 */

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  private_key_id?: string;
}

export type PushFailure =
  | "not_configured"
  | "token_unregistered"
  | "token_invalid"
  | "credential_rejected"
  | "fcm_unavailable"
  | "fcm_rejected"
  | "network";

export interface PushResult {
  ok: boolean;
  /** FCM's own message id when it accepted the send. */
  message_id?: string;
  failure?: PushFailure;
  /** FCM's error status, e.g. `UNREGISTERED` or `INVALID_ARGUMENT`. */
  error_status?: string;
  http_status?: number;
  retryable?: boolean;
}

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
/** Access tokens last an hour; cached a few minutes short so a request never races the expiry. */
const TOKEN_CACHE_KEY = "fcm:access_token";
const TOKEN_CACHE_SECONDS = 50 * 60;

function base64url(bytes: Uint8Array | string): string {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let binary = "";
  for (const byte of raw) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The credential: a Worker secret first, then KV, because either may be how it was installed. */
export async function loadServiceAccount(env: Env): Promise<ServiceAccount | null> {
  const candidates: (string | null | undefined)[] = [env.FCM_SERVICE_ACCOUNT];
  try {
    candidates.push(await env.MEDIA_KV.get("fcm:service_account"));
  } catch {
    // KV being unavailable is not a reason to skip the secret we already have.
  }
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as ServiceAccount;
      if (parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
    } catch {
      // A malformed credential is reported by the caller as not_configured, never echoed.
    }
  }
  return null;
}

async function signJwt(account: ServiceAccount, now: number): Promise<string> {
  const header = { alg: "RS256", typ: "JWT", ...(account.private_key_id ? { kid: account.private_key_id } : {}) };
  const claims = {
    iss: account.client_email,
    scope: SCOPE,
    aud: TOKEN_ENDPOINT,
    iat: now,
    exp: now + 3600,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const pem = account.private_key
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}

/** A cached access token, or a fresh one. Never returned to a caller outside this module. */
async function accessToken(env: Env, account: ServiceAccount): Promise<string | null> {
  try {
    const cached = await env.MEDIA_KV.get(TOKEN_CACHE_KEY);
    if (cached) return cached;
  } catch {
    // Fall through to minting one.
  }
  const assertion = await signJwt(account, Math.floor(Date.now() / 1000));
  const response = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!response.ok) return null;
  const body = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) return null;
  try {
    await env.MEDIA_KV.put(TOKEN_CACHE_KEY, body.access_token, {
      expirationTtl: Math.min(body.expires_in ?? TOKEN_CACHE_SECONDS, TOKEN_CACHE_SECONDS),
    });
  } catch {
    // Caching is an optimisation; a failed write only means the next send signs again.
  }
  return body.access_token;
}

/** The last few characters of a token: enough to tell two phones apart in a report, useless alone. */
export function tokenSuffix(token: string): string {
  return token.length <= 6 ? "…" : `…${token.slice(-6)}`;
}

export interface PushMessage {
  title: string;
  body: string;
  /** Where the app should go when the notification is tapped. */
  route?: string;
  data?: Record<string, string>;
  /**
   * How long FCM may keep trying to deliver this, in seconds. After that the message is dropped
   * rather than delivered late: a ring that arrives after the call is over is worse than no ring.
   */
  ttl_seconds?: number;
  /**
   * Messages that share a key replace each other on the device, so the ring for one call cannot
   * stack up behind an older one.
   */
  collapse_key?: string;
  /** Android channel. The app creates them; a call needs its own, with a ringtone. */
  channel_id?: string;
}

/**
 * Send one notification to one device token. Never throws: a push that fails is a value, because
 * the caller has to tell the person something true about it.
 */
export async function sendPush(env: Env, token: string, message: PushMessage): Promise<PushResult> {
  const account = await loadServiceAccount(env);
  if (!account) return { ok: false, failure: "not_configured" };

  let bearer: string | null;
  try {
    bearer = await accessToken(env, account);
  } catch {
    return { ok: false, failure: "network", retryable: true };
  }
  if (!bearer) return { ok: false, failure: "credential_rejected" };

  const payload = {
    message: {
      token,
      notification: { title: message.title, body: message.body },
      data: { ...(message.route ? { route: message.route } : {}), ...(message.data ?? {}) },
      android: {
        priority: "high",
        ...(message.ttl_seconds ? { ttl: `${Math.max(0, Math.round(message.ttl_seconds))}s` } : {}),
        ...(message.collapse_key ? { collapse_key: message.collapse_key } : {}),
        notification: { channel_id: message.channel_id ?? "ramadan_plus", default_sound: true },
      },
    },
  };

  let response: Response;
  try {
    response = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, failure: "network", retryable: true };
  }

  if (response.ok) {
    const body = (await response.json().catch(() => ({}))) as { name?: string };
    return { ok: true, message_id: body.name, http_status: response.status };
  }

  // FCM's own words: {"error":{"status":"NOT_FOUND","message":"Requested entity was not found.",
  // "details":[{"errorCode":"UNREGISTERED"}]}}. Only the status and the code are kept; the message
  // is not echoed, because it can quote the token back.
  const body = (await response.json().catch(() => ({}))) as {
    error?: { status?: string; details?: { errorCode?: string }[] };
  };
  const errorStatus = body.error?.details?.[0]?.errorCode ?? body.error?.status;
  const failure = classify(response.status, errorStatus);
  return {
    ok: false,
    failure,
    error_status: errorStatus,
    http_status: response.status,
    retryable: failure === "fcm_unavailable" || failure === "network",
  };
}

function classify(httpStatus: number, errorStatus: string | undefined): PushFailure {
  if (errorStatus === "UNREGISTERED") return "token_unregistered";
  if (errorStatus === "INVALID_ARGUMENT" || errorStatus === "SENDER_ID_MISMATCH") return "token_invalid";
  if (httpStatus === 401 || httpStatus === 403) return "credential_rejected";
  if (httpStatus === 429 || httpStatus >= 500) return "fcm_unavailable";
  return "fcm_rejected";
}
