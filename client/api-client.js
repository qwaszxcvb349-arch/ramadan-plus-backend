/**
 * RAMADAN+ API client.
 *
 * One file, no dependencies, ES module. Every function answers `{ ok: true, data }` or
 * `{ ok: false, error }` and none of them throws: a screen should never have to wrap a call in
 * try/catch, and a network failure should look the same as a refused request.
 *
 * The app stays offline-first. Nothing here runs unless a screen asks for it, and a failure here
 * must never block reading the Quran or logging a deed - it means "not synced", not "broken".
 */

/** The only place the server address lives. Change it here and nowhere else. */
export const BASE_URL = "https://ramadan-plus-backend.hmoo-al-king.workers.dev/v1";

/** Where the tokens are kept. The app can replace these two with its own storage. */
let session = { access_token: null, refresh_token: null };

export function setSession(tokens) {
  session = {
    access_token: tokens?.access_token ?? null,
    refresh_token: tokens?.refresh_token ?? null,
  };
}

export function getSession() {
  return { ...session };
}

export function isSignedIn() {
  return Boolean(session.access_token);
}

async function request(path, { method = "GET", body, auth = true, retryOn401 = true } = {}) {
  let response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(auth && session.access_token ? { authorization: `Bearer ${session.access_token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (cause) {
    // No network is not an error state in this app: it is the normal state half the time.
    return { ok: false, error: { code: "offline", message: "لا يوجد اتصال بالإنترنت.", cause } };
  }

  // An expired access token is refreshed once, then the call is made again with the new one.
  if (response.status === 401 && auth && retryOn401 && session.refresh_token) {
    const refreshed = await refreshSession();
    if (refreshed.ok) return request(path, { method, body, auth, retryOn401: false });
  }

  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (response.ok) return { ok: true, data, status: response.status };
  return {
    ok: false,
    status: response.status,
    error: data?.error ?? { code: "http_" + response.status, message: "حصل خطأ غير متوقع." },
  };
}

async function refreshSession() {
  if (!session.refresh_token) return { ok: false, error: { code: "no_session", message: "لازم تسجل دخول تاني." } };
  const res = await request("/auth/refresh", {
    method: "POST",
    body: { refresh_token: session.refresh_token },
    auth: false,
    retryOn401: false,
  });
  if (!res.ok) {
    setSession({});
    return res;
  }
  setSession(res.data.tokens ?? res.data);
  return { ok: true, data: getSession() };
}

/**
 * The device account: one account per phone, no number and no code.
 *
 * This is the path the app runs on while phone sign-in is closed, and the one the family screen
 * uses today. It creates a real account on first call and returns a session; call it once per
 * install and keep the tokens.
 */
export async function signInAsDevice({ deviceId, deviceName, platform = "android" } = {}) {
  const res = await request("/auth/anonymous", {
    method: "POST",
    body: { device_id: deviceId, device_name: deviceName, platform },
    auth: false,
  });
  if (res.ok) setSession(res.data.tokens ?? {});
  return res;
}

/**
 * Phone sign-in, in two steps, in one function.
 *
 * CLOSED on the deployed worker until a real sender exists: it answers
 * `{ ok: false, error: { code: "signin_disabled" } }` with an Arabic sentence. Use
 * `signInAsDevice` for now.
 *
 * `signInWithPhone("+2010...")` sends the code and answers `{ data: { step: "code_sent", ... } }`.
 * `signInWithPhone("+2010...", { code: "123456" })` completes it and keeps the session.
 *
 * While the server has no email sender, the code comes back in the answer itself with
 * `delivery: "screen"` - it is shown on the screen, not sent anywhere. When a sender is connected
 * the server stops returning it and answers `delivery: "email"` instead, and this function needs no
 * change: read `data.delivery` to know which happened.
 */
export async function signInWithPhone(phone, { code, deviceId, deviceName, platform = "android" } = {}) {
  if (!code) {
    return request("/auth/phone/start", {
      method: "POST",
      body: { phone, device_id: deviceId, device_name: deviceName, platform },
      auth: false,
    });
  }
  const res = await request("/auth/phone/verify", {
    method: "POST",
    body: { phone, code, device_id: deviceId, device_name: deviceName, platform },
    auth: false,
  });
  if (res.ok) {
    setSession(res.data.tokens ?? {});
    return { ok: true, data: res.data };
  }
  return res;
}

/** Join a family or any group by the six-character code its owner shares. */
export async function joinGroupByCode(joinCode) {
  return request("/groups/join", { method: "POST", body: { join_code: String(joinCode).trim().toUpperCase() } });
}

/** Everything the home screen needs in one call: points, settings, progress, deeds, rewards. */
export async function sync() {
  return request("/sync");
}

/** The whole account in one JSON document, ready to be saved as a file. */
export async function backup() {
  return request("/backup");
}

/**
 * Put a backup file back. `mode` is "merge" (default: fill the gaps) or "replace" (worship rows
 * only: clear them and rebuild from the file). Identity, points and badges are never taken from a
 * file, and the answer names them in `ignored` so a screen can say so plainly.
 */
export async function restore(file, { mode = "merge" } = {}) {
  return request(`/backup/restore?mode=${mode === "replace" ? "replace" : "merge"}`, {
    method: "POST",
    body: file,
  });
}

/**
 * Ask the assistant. The model key lives on the server; nothing here holds one.
 *
 * Three statuses come back and they are not the same thing:
 *   "grounded" - a religious question answered from the server's corpus. `sources` is non-empty and
 *                `sourced` is true. Show the sources.
 *   "general"  - not a religious question, so it was answered from the model's own knowledge.
 *                `sources` is empty and `disclaimer_ar` says so; show that sentence with the answer.
 *   "declined" - the server would not answer. Show `answer` as an answer, not as an error.
 * Never show a source row for "general", and never show "general" as a refusal.
 */
export async function askAssistant(question, { locale = "ar" } = {}) {
  return request("/assistant/ask", { method: "POST", body: { question, locale } });
}
