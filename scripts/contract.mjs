#!/usr/bin/env node
// Drives the public API contract end to end against any base URL.
//   node scripts/contract.mjs https://host/v1        (or CONTRACT_BASE_URL)
// Exits 0 when every step matches the contract, 1 on the first divergence,
// printing the request and the response that disagreed.
//
// Every account it creates, it deletes again before it exits, on success and on divergence
// alike. A run used to leave four accounts behind (two guests, two email), which is how 90
// dead accounts accumulated on the real database. CONTRACT_KEEP=1 skips the cleanup when you
// want to look at what a failed run left behind.
const BASE = (process.argv[2] || process.env.CONTRACT_BASE_URL || "http://127.0.0.1:8787/v1").replace(/\/$/, "");
const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
let step = 0;

function fail(name, req, res, why) {
  console.error(`\nDIVERGENCE at step ${step}: ${name}`);
  console.error(`  ${why}`);
  console.error(`  request:  ${req.method} ${req.url}`);
  if (req.body !== undefined) console.error(`  body:     ${JSON.stringify(req.body)}`);
  console.error(`  response: ${res.status}`);
  console.error(`  body:     ${typeof res.body === "string" ? res.body : JSON.stringify(res.body)}`);
  throw new Divergence(name);
}

/** Thrown by fail(); the wrapper at the bottom cleans up and then exits 1. */
class Divergence extends Error {
  constructor(name) {
    super(`contract divergence: ${name}`);
    this.name = "Divergence";
  }
}

/** Every account this run created, so it can delete them all before it exits. */
const created = [];

/**
 * Deletes the accounts this run made. Best effort: a cleanup failure must never hide the
 * contract result, so each one is reported and the loop carries on.
 */
async function cleanup() {
  if (process.env.CONTRACT_KEEP === "1") {
    if (created.length > 0) console.log(`\ncleanup skipped (CONTRACT_KEEP=1): ${created.length} accounts left behind`);
    return;
  }
  if (created.length === 0) return;
  let deleted = 0;
  for (const account of created) {
    try {
      const res = await fetch(`${BASE}/accounts/me`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${account.token}` },
      });
      if (res.status === 204 || res.status === 401) deleted += 1;
      else console.error(`  cleanup: ${account.label} delete -> ${res.status} ${await res.text()}`);
    } catch (error) {
      console.error(`  cleanup: ${account.label} delete failed: ${error instanceof Error ? error.message : error}`);
    }
  }
  console.log(`\ncleanup: deleted ${deleted} of ${created.length} accounts this run created`);
}

async function call(name, method, path, { token, body, expect } = {}) {
  step++;
  const url = `${BASE}${path}`;
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  const want = expect ?? [200, 201, 204];
  if (!want.includes(res.status)) fail(name, { method, url, body }, { status: res.status, body: parsed }, `expected HTTP ${want.join("/")}`);
  console.log(`ok ${String(step).padStart(2)} ${name} -> ${res.status}`);
  return parsed;
}

function must(name, cond, detail) {
  if (!cond) fail(name, { method: "-", url: "-" }, { status: "-", body: detail }, "assertion failed");
}

const email = (who) => `contract-${tag}-${who}@example.com`;
const password = "contract-password-1";

// 0. the guest account: the first call every install makes, and the one where a silent regression
// takes the whole app down because the app correctly refuses to retry it.
async function run() {
  const guestDevice = `contract-guest-${tag}`;
  const guestBody = { device_id: guestDevice, device_name: "contract", platform: "android" };
  const guest = await call("anonymous sign-in", "POST", "/auth/anonymous", { body: guestBody });
  must("anonymous sign-in returns tokens", Boolean(guest.tokens?.access_token && guest.user?.id), guest);
  created.push({ label: "guest", token: guest.tokens.access_token });
  const guestAgain = await call("anonymous sign-in again, same device id", "POST", "/auth/anonymous", { body: guestBody });
  must("second anonymous call returns tokens", Boolean(guestAgain.tokens?.access_token), guestAgain);
  created.push({ label: "guest-again", token: guestAgain.tokens.access_token });
  // Measured, not assumed: the endpoint creates a new account every time, even for the same device.
  // That is why the app calls it once per install and treats a retry as a new account.
  must(
    "second anonymous call makes a different account",
    guestAgain.user?.id && guestAgain.user.id !== guest.user.id,
    { first: guest.user?.id, second: guestAgain.user?.id },
  );
  console.log(`     guest accounts: ${guest.user.id} then ${guestAgain.user.id}`);

  // 1. two accounts
  const a = await call("register account A", "POST", "/auth/email/register", {
    body: { email: email("a"), password, display_name: "أحمد", device_id: `dev-a-${tag}` },
  });
  const b = await call("register account B", "POST", "/auth/email/register", {
    body: { email: email("b"), password, display_name: "مريم", device_id: `dev-b-${tag}` },
  });
  const A = { token: a.tokens.access_token, id: a.user.id };
  const B = { token: b.tokens.access_token, id: b.user.id };
  must("register account A", A.token && A.id, a);
  must("register account B", B.token && B.id, b);
  created.push({ label: "A", token: A.token }, { label: "B", token: B.token });

  // 2. friendship
  await call("A asks B to be friends", "POST", "/friends/requests", { token: A.token, body: { user_id: B.id } });
  const pending = await call("B lists incoming requests", "GET", "/friends/requests", { token: B.token });
  const request = (pending.items ?? pending.requests ?? []).find(
    (r) => (r.direction ?? "incoming") === "incoming" && (r.user?.id ?? r.from_user_id ?? r.from?.id ?? r.user_id) === A.id,
  );
  must("B lists incoming requests", request, pending);
  await call("B accepts the request", "POST", `/friends/requests/${request.id}/accept`, { token: B.token });
  const friends = await call("A lists friends", "GET", "/friends", { token: A.token });
  must(
    "A lists friends",
    (friends.items ?? friends.friends ?? []).some((f) => (f.id ?? f.user?.id ?? f.friend?.id ?? f.user_id) === B.id),
    friends,
  );

  // 3. direct conversation and a message both ways
  const direct = await call("A opens a direct conversation", "POST", "/conversations/direct", { token: A.token, body: { user_id: B.id } });
  const convId = direct.id ?? direct.conversation?.id;
  must("A opens a direct conversation", convId, direct);
  const sent = await call("A sends a message", "POST", `/conversations/${convId}/messages`, {
    token: A.token,
    body: { client_id: `cid-${tag}-1`, type: "text", body: "السلام عليكم" },
  });
  const seq = sent.seq ?? sent.message?.seq;
  must("A sends a message", seq !== undefined, sent);
  const history = await call("B reads the conversation", "GET", `/conversations/${convId}/messages`, { token: B.token });
  const got = (history.items ?? []).find((m) => m.body === "السلام عليكم");
  must("B reads the conversation", got, history);
  must("B reads the conversation", got.seq === seq, { expected_seq: seq, got });

  // 4. points: award once, then replay the same source and get nothing
  const source = `contract-${tag}`;
  const award = await call("A records a quran page", "POST", "/points/events", {
    token: A.token,
    body: { kind: "quran_page", source_id: source },
  });
  must("A records a quran page", award.awarded === 5 && award.duplicate === false, award);
  const replay = await call("A replays the same event", "POST", "/points/events", {
    token: A.token,
    body: { kind: "quran_page", source_id: source },
  });
  must("A replays the same event", replay.awarded === 0 && replay.duplicate === true, replay);
  must("A replays the same event", replay.balance === award.balance, { first: award, replay });

  // 5. group: member reads history, then loses it the moment they are removed
  const group = await call("A creates a group", "POST", "/groups", { token: A.token, body: { name: `عائلة ${tag}` } });
  const groupId = group.id ?? group.group?.id;
  must("A creates a group", groupId, group);
  const invite = await call("A invites B", "POST", `/groups/${groupId}/invites`, { token: A.token, body: { user_ids: [B.id] } });
  must("A invites B", (invite.created ?? []).length === 1, invite);
  await call("B accepts the invite", "POST", `/groups/invites/${invite.created[0]}/accept`, { token: B.token });
  const groupConv = await call("A opens the group conversation", "POST", "/conversations/group", { token: A.token, body: { group_id: groupId } });
  const gConvId = groupConv.id ?? groupConv.conversation?.id;
  must("A opens the group conversation", gConvId, groupConv);
  await call("A sends into the group", "POST", `/conversations/${gConvId}/messages`, {
    token: A.token,
    body: { client_id: `cid-${tag}-2`, type: "text", body: "رمضان كريم" },
  });
  const seen = await call("B reads the group history", "GET", `/conversations/${gConvId}/messages`, { token: B.token });
  must("B reads the group history", (seen.items ?? []).some((m) => m.body === "رمضان كريم"), seen);
  await call("A removes B from the group", "DELETE", `/groups/${groupId}/members/${B.id}`, { token: A.token, expect: [204] });
  await call("B can no longer read the group history", "GET", `/conversations/${gConvId}/messages`, { token: B.token, expect: [404] });
  await call("B can no longer read the group", "GET", `/groups/${groupId}`, { token: B.token, expect: [404] });

  // 6. the refusals the client must be able to trust
  const stranger = await call("register account C (a stranger to A)", "POST", "/auth/email/register", {
    body: { email: email("c"), password, display_name: "غريب", device_id: `dev-c-${tag}` },
  });
  const C = { token: stranger.tokens.access_token, id: stranger.user.id };
  created.push({ label: "C", token: C.token });
  const strangerInvite = await call("A cannot invite a stranger", "POST", `/groups/${groupId}/invites`, {
    token: A.token,
    body: { user_ids: [C.id] },
    expect: [403],
  });
  must("A cannot invite a stranger", strangerInvite.error?.code === "forbidden", strangerInvite);
  // B was removed in step 18, so B is a friend and not a member: a fresh invite is allowed,
  // a second one is a pending duplicate, and after accepting it is "already in the group".
  const reinvite = await call("A invites the friend who was removed", "POST", `/groups/${groupId}/invites`, {
    token: A.token,
    body: { user_ids: [B.id] },
  });
  must("A invites the friend who was removed", (reinvite.created ?? []).length === 1, reinvite);
  const duplicateInvite = await call("A cannot send the same pending invite twice", "POST", `/groups/${groupId}/invites`, {
    token: A.token,
    body: { user_ids: [B.id] },
    expect: [409],
  });
  must("A cannot send the same pending invite twice", /pending invite/i.test(duplicateInvite.error?.message ?? ""), duplicateInvite);
  await call("B accepts the new invite", "POST", `/groups/invites/${reinvite.created[0]}/accept`, { token: B.token });
  const memberInvite = await call("A cannot invite an existing member", "POST", `/groups/${groupId}/invites`, {
    token: A.token,
    body: { user_ids: [B.id] },
    expect: [409],
  });
  must("A cannot invite an existing member", /already in the group/i.test(memberInvite.error?.message ?? ""), memberInvite);

  const blank = await call("a whitespace-only message is refused", "POST", `/conversations/${convId}/messages`, {
    token: A.token,
    body: { client_id: `cid-${tag}-blank`, type: "text", body: "   " },
    expect: [400],
  });
  must("a whitespace-only message is refused", blank.error?.code === "validation_failed", blank);

  // Google sign-in has two honest states: not configured yet (503, named as such) or configured
  // and refusing a token that is not Google's (401, with a reason). What it must never do is accept
  // a junk token or answer with a bare "rejected" that hides which check failed.
  const google = await call("Google sign-in refuses a token that is not Google's", "POST", "/auth/google", {
    body: { id_token: "x".repeat(40), device_id: `dev-g-${tag}` },
    expect: [401, 503],
  });
  const googleCode = google.error?.code;
  must(
    "Google sign-in says why it refused",
    googleCode === "google_sign_in_unavailable" || googleCode === "google_token_invalid",
    google,
  );
  console.log(`     google sign-in: ${googleCode}`);

  // The references endpoint: public, no model, and every row carries the credit its licence
  // requires. This is the piece the app renders under an answer.
  const refs = await call(
    "references are served with the credit their licence requires",
    "GET",
    "/references/search?q=" + encodeURIComponent("صيام المريض"),
  );
  must("references come back", Array.isArray(refs.quran) && refs.quran.length > 0, refs);
  const firstVerse = refs.quran[0];
  must("a verse carries its text", typeof firstVerse.text === "string" && firstVerse.text.length > 10, firstVerse);
  must("a verse carries a checkable reference", /الآية/.test(firstVerse.reference_ar ?? ""), firstVerse);
  must(
    "a verse carries the credit, as a field and not a footnote",
    firstVerse.credit?.required === true && firstVerse.credit.url === "https://tanzil.net" && firstVerse.credit.label === "Tanzil Project",
    firstVerse,
  );
  must("the credits are listed at the top level too", Array.isArray(refs.credits) && refs.credits.length > 0, refs);
  const oneRef = await call("one reference by id", "GET", "/references/q:2:183");
  must("the stored text comes back", typeof oneRef.text === "string" && oneRef.text.length > 10, oneRef);

  // The assistant: with a model key configured it must answer; on a host with no key
  // (CONTRACT_ASSISTANT=unconfigured, e.g. a local dev worker without the secret) it must
  // refuse with the documented code and the Arabic text the app shows.
  const assistant = await call("the assistant answers a real question", "POST", "/assistant/ask", {
    token: A.token,
    body: { question: "ما حكم صيام المريض في رمضان؟", locale: "ar" },
    expect: process.env.CONTRACT_ASSISTANT === "unconfigured" ? [503] : [200],
  });
  if (process.env.CONTRACT_ASSISTANT === "unconfigured") {
    must("the assistant says it is unavailable", assistant.error?.code === "assistant_unavailable", assistant);
    must(
      "the assistant says it is unavailable",
      /المساعد الذكي مش متاح دلوقتي/.test(assistant.error?.message ?? "") && /جرّب تاني بعدين/.test(assistant.error?.message ?? ""),
      assistant,
    );
  } else {
    must("the answer says whether it is grounded", ["grounded", "declined"].includes(assistant.status), assistant);
    must("the assistant answers", typeof assistant.answer === "string" && assistant.answer.length >= 10, assistant);
    must("the assistant answers", /[\u0600-\u06FF]/.test(assistant.answer), assistant);
    must("the assistant answers", typeof assistant.disclaimer_ar === "string" && assistant.disclaimer_ar.length > 0, assistant);
    must("the assistant answers", assistant.request_id !== undefined, assistant);
    if (assistant.status === "grounded") {
      must("a grounded answer carries sources", Array.isArray(assistant.sources) && assistant.sources.length > 0, assistant);
      for (const source of assistant.sources) {
        must("every source carries its text", typeof source.text === "string" && source.text.length > 10, source);
        must("every source carries a checkable reference", typeof source.reference_ar === "string" && source.reference_ar.length > 3, source);
        must(
          "every source carries the credit its licence requires",
          source.credit?.required === true && typeof source.credit.url === "string" && source.credit.url.length > 0,
          source,
        );
        if (source.type === "hadith") must("a hadith carries its grade", typeof source.grade === "string" && source.grade.length > 0, source);
      }
      must("the credits are listed at the top level", Array.isArray(assistant.credits) && assistant.credits.length > 0, assistant);
    } else {
      must("a decline is an answer, not an error", assistant.sources.length === 0 && assistant.decline_reason !== null, assistant);
    }
    console.log(`     status: ${assistant.status}, sources: ${assistant.sources.length}`);
    console.log(`     answer: ${assistant.answer.slice(0, 90).replace(/\s+/g, " ")}...`);
  }


  console.log(`\nCONTRACT OK against ${BASE} (${step} calls)`);
}

let exitCode = 0;
try {
  await run();
} catch (error) {
  if (!(error instanceof Divergence)) console.error(error);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exitCode = exitCode;