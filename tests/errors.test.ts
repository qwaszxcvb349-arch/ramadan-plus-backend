import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

const db = () => env.DB;

async function post(payload: unknown, token?: string) {
  return api("/errors", { token, body: payload });
}

describe("the app's own envelope", () => {
  it("stores one row per event, keeps the count, and acks by the app's signature", async () => {
    const body = {
      client: "ramadan-plus-android",
      install: "install-abc",
      device: "android 14 (sdk 34) · samsung SM-A155F · app 0.9",
      events: [
        { id: "row-7f3a", at: 1765572000000, kind: "playback", message: "تعذر تشغيل التلاوة", count: 3, detail: "surah=2 ayah=255 reciter=alafasy" },
        { id: "row-9c1b", at: 1765572001000, kind: "network", message: "GET /me answered 500", count: 1 },
      ],
    };
    const res = await api("/errors", { body });
    expect(res.status).toBe(202);
    expect(res.body.accepted).toBe(2);
    // The app drops exactly what is echoed: its own kind|message key, plus the event time.
    // The app acknowledges by the id it generated, so that exact string comes back, verbatim.
    expect(res.body.ack).toEqual([
      { id: "row-7f3a", signature: "playback|تعذر تشغيل التلاوة", at: 1765572000000 },
      { id: "row-9c1b", signature: "network|GET /me answered 500", at: 1765572001000 },
    ]);
    expect(res.body.ids).toEqual(["row-7f3a", "row-9c1b"]);

    const rows = await db()
      .prepare(`SELECT kind, message, detail, occurrence_count, install_id, client_ts FROM client_errors WHERE install_id = 'install-abc' ORDER BY client_ts`)
      .all<any>();
    const list = rows.results ?? [];
    expect(list.length).toBe(2);
    expect(list[0].kind).toBe("playback");
    expect(list[0].message).toBe("تعذر تشغيل التلاوة");
    // The count is the only record of how often it actually failed, so it is a column.
    expect(list[0].occurrence_count).toBe(3);
    expect(list[1].occurrence_count).toBe(1);
    expect(list[0].install_id).toBe("install-abc");
    expect(list[0].client_ts).toBe("2025-12-12T20:40:00.000Z");
  });

  it("stores a re-sent event once, and still acks it so the app can drop it", async () => {
    const event = { at: 1765572000000, kind: "crash", message: "same crash", count: 2 };
    const first = await api("/errors", { body: { client: "c", install: "install-retry", device: "d", events: [event] } });
    const second = await api("/errors", { body: { client: "c", install: "install-retry", device: "d", events: [event] } });
    expect(first.body.accepted).toBe(1);
    expect(second.body.accepted).toBe(0);
    expect(second.body.duplicates).toBe(1);
    expect(second.body.ack).toEqual([{ id: "crash|same crash", signature: "crash|same crash", at: 1765572000000 }]);
    const count = await db().prepare(`SELECT COUNT(*) AS n FROM client_errors WHERE install_id = 'install-retry'`).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("keeps an event with an id to one row per install, and acks that id again", async () => {
    const event = { id: "row-retry-1", at: 1765572000000, kind: "crash", message: "same crash", count: 2 };
    const body = { client: "c", install: "install-id-retry", device: "d", events: [event] };
    const first = await api("/errors", { body });
    const second = await api("/errors", { body });
    expect(first.body.ids).toEqual(["row-retry-1"]);
    expect(second.body.accepted).toBe(0);
    expect(second.body.duplicates).toBe(1);
    expect(second.body.ack[0].id).toBe("row-retry-1");
    const count = await db().prepare(`SELECT COUNT(*) AS n FROM client_errors WHERE install_id = 'install-id-retry'`).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("stores a row with no kind as other, and says so in the answer", async () => {
    const res = await api("/errors", {
      body: {
        client: "c",
        install: "install-nokind",
        device: "d",
        events: [
          { id: "row-nokind", at: 1765572000000, message: "no kind here" },
          { id: "row-withkind", at: 1765572000000, kind: "crash", message: "has a kind" },
        ],
      },
    });
    expect(res.status).toBe(202);
    // Accepted still means stored; coerced is how many of them were not well formed.
    expect(res.body.accepted).toBe(2);
    expect(res.body.coerced).toBe(1);
    expect(res.body.ack[0]).toMatchObject({ id: "row-nokind", coerced: true });
    expect(res.body.ack[1].coerced).toBeUndefined();
    const row = await db().prepare(`SELECT kind FROM client_errors WHERE client_id = 'row-nokind'`).first<any>();
    expect(row.kind).toBe("other");
  });

  it("answers 400 for an envelope whose events carry nothing, so the phone keeps them", async () => {
    const res = await api("/errors", { body: { client: "c", install: "i", device: "d", events: [{ at: 1 }, {}] } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_failed");
  });
});

describe("the app's error log", () => {
  it("stores one report and hands back the client's row id so the queue can drop it", async () => {
    const res = await post({
      client_id: "row-1",
      kind: "crash",
      message: "NullPointerException: boom",
      detail: "at com.ramadanplus.Foo.bar(Foo.kt:42)",
      app_version: "0.9",
      platform: "android",
      device: { model: "Pixel 6", sdk: 33 },
      client_ts: "2026-12-12T08:00:00.000Z",
    });
    expect(res.status).toBe(202);
    expect(res.body.accepted).toBe(1);
    expect(res.body.ids).toEqual(["row-1"]);

    const row = await db().prepare(`SELECT * FROM client_errors WHERE client_id = 'row-1'`).first<any>();
    expect(row.kind).toBe("crash");
    expect(row.message).toContain("NullPointerException");
    expect(row.detail).toContain("Foo.kt:42");
    expect(row.app_version).toBe("0.9");
    // A device object survives as text rather than being dropped.
    expect(row.device).toContain("Pixel 6");
    // The body as sent is kept, so a field this route does not know about is not lost.
    expect(JSON.parse(row.raw).device.model).toBe("Pixel 6");
    // No account was given, and the address is stored only as a hash.
    expect(row.user_id).toBeNull();
    expect(row.ip_hash).not.toContain("10.");
  });

  it("takes an array and { items }, and attaches the account when the token is good", async () => {
    const user = await newUser("أ");
    const asArray = await post(
      [
        { client_id: "row-a", kind: "network", message: "timeout" },
        { client_id: "row-b", kind: "playback", message: "reciter audio 403" },
      ],
      user.token,
    );
    expect(asArray.status).toBe(202);
    expect(asArray.body.accepted).toBe(2);

    const asItems = await post({ items: [{ client_id: "row-c", kind: "crash", message: "oom" }] }, user.token);
    expect(asItems.body.accepted).toBe(1);

    const rows = await db().prepare(`SELECT user_id FROM client_errors WHERE client_id IN ('row-a','row-b','row-c')`).all<any>();
    expect((rows.results ?? []).every((row) => row.user_id === user.id)).toBe(true);
  });

  it("stores the same client row only once, and still says it landed", async () => {
    const first = await post({ client_id: "same-row", kind: "crash", message: "once" });
    const second = await post({ client_id: "same-row", kind: "crash", message: "once" });
    expect(first.body.accepted).toBe(1);
    expect(second.status).toBe(202);
    expect(second.body.accepted).toBe(0);
    expect(second.body.duplicates).toBe(1);
    // Echoed either way: from the queue's side the row is safely stored.
    expect(second.body.ids).toEqual(["same-row"]);

    const count = await db().prepare(`SELECT COUNT(*) AS n FROM client_errors WHERE client_id = 'same-row'`).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("accepts a report from an expired or missing token instead of refusing it", async () => {
    const anon = await post({ client_id: "row-noauth", kind: "crash", message: "before sign-in" });
    expect(anon.status).toBe(202);
    const stale = await post({ client_id: "row-stale", kind: "crash", message: "after expiry" }, "not-a-real-token");
    expect(stale.status).toBe(202);
    const rows = await db().prepare(`SELECT user_id FROM client_errors WHERE client_id IN ('row-noauth','row-stale')`).all<any>();
    expect((rows.results ?? []).length).toBe(2);
    expect((rows.results ?? []).every((row) => row.user_id === null)).toBe(true);
  });

  it("refuses a body that is not JSON, and a row with nothing in it is not stored", async () => {
    const bad = await api("/errors", { body: undefined, method: "POST", headers: { "content-type": "application/json" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("validation_failed");

    const empty = await post({ kind: "crash" });
    expect(empty.status).toBe(202);
    expect(empty.body.accepted).toBe(0);
  });

  it("stops a flood from one address without losing the phone's queue", async () => {
    const ip = "10.9.9.9";
    let limited = 0;
    for (let i = 0; i < 31; i += 1) {
      const res = await api("/errors", { ip, body: { client_id: `flood-${i}`, kind: "network", message: "flood" } });
      if (res.status === 429) limited += 1;
    }
    expect(limited).toBe(1);
    // A different address is unaffected.
    const other = await api("/errors", { ip: "10.9.9.10", body: { client_id: "flood-other", kind: "network", message: "x" } });
    expect(other.status).toBe(202);
  });

  it("reads the log back only with the service token", async () => {
    const token = (env as any).SELF_HEAL_TOKEN as string | undefined;
    const none = await api("/errors?limit=5");
    expect(none.status).toBe(token ? 401 : 503);

    if (!token) return;
    await post({ client_id: "row-read", kind: "network", message: "read me" });
    const read = await api("/errors?limit=5", { token });
    expect(read.status).toBe(200);
    expect(read.body.items.length).toBeGreaterThan(0);
    expect(read.body.items[0]).toHaveProperty("kind");
    expect(read.body.by_kind.length).toBeGreaterThan(0);
    // A person's token is not a service token.
    const user = await newUser("ب");
    const refused = await api("/errors", { token: user.token });
    expect(refused.status).toBe(401);
  });
});

describe("the 30-day retention", () => {
  const insert = async (clientId: string, kind: string, message: string, daysAgo: number) => {
    const at = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    await db()
      .prepare(
        `INSERT INTO client_errors (id, user_id, client_id, dedupe_key, kind, message, occurrence_count, received_at)
         VALUES (?, NULL, ?, ?, ?, ?, 1, ?)`,
      )
      .bind(`id-${clientId}`, clientId, `key-${clientId}`, kind, message, at)
      .run();
  };

  it("deletes an old row only when a newer row of the same failure exists, and reports the count", async () => {
    const { purgeOldClientErrors } = await import("../src/routes/errors");
    // Still failing: an old row and a recent one. The old one goes, the recent one stays.
    await insert("recurring-old", "crash", "still happening", 40);
    await insert("recurring-new", "crash", "still happening", 2);
    // Gone quiet: one old row, nothing since. It is the last evidence, so it stays.
    await insert("quiet-old", "network", "gone quiet", 40);
    // Fresh, nothing to do.
    await insert("fresh", "playback", "fresh", 1);

    const purged = await purgeOldClientErrors(env as any, 30);
    expect(purged).toBe(1);

    const left = await db()
      .prepare(`SELECT client_id FROM client_errors WHERE client_id LIKE 'recurring-%' OR client_id LIKE 'quiet-%' OR client_id = 'fresh'`)
      .all<any>();
    const ids = (left.results ?? []).map((row) => row.client_id).sort();
    expect(ids).toEqual(["fresh", "quiet-old", "recurring-new"]);
  });
});
