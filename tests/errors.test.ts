import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

const db = () => env.DB;

async function post(payload: unknown, token?: string) {
  return api("/errors", { token, body: payload });
}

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
