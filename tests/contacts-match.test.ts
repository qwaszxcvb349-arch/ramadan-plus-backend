import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

const now = () => new Date().toISOString();

async function giveNumber(userId: string, phone: string) {
  await env.DB.prepare(`INSERT INTO phone_numbers (phone, user_id, verified_at, created_at) VALUES (?, ?, ?, ?)`)
    .bind(phone, userId, now(), now())
    .run();
}

describe("matching an address book", () => {
  it("answers which numbers have accounts, in request order, and stays silent about the rest", async () => {
    const me = await newUser("أنا");
    const friend = await newUser("صديق");
    const stranger = await newUser("غريب");
    await giveNumber(friend.id, "+201000000101");
    await giveNumber(stranger.id, "+201000000102");
    await giveNumber(me.id, "+201000000103");
    await befriend(me, friend);

    const res = await api("/contacts/match", {
      token: me.token,
      body: { phones: ["+201000000102", "+201000000999", "+201000000101", "+201000000103"] },
    });
    expect(res.status).toBe(200);
    expect(res.body.checked).toBe(4);
    expect(res.body.matched).toBe(3);
    // Order follows the request, so the client can map back without trusting us to preserve anything.
    expect(res.body.matches.map((m: { phone: string }) => m.phone)).toEqual([
      "+201000000102",
      "+201000000101",
      "+201000000103",
    ]);
    const byPhone = Object.fromEntries(res.body.matches.map((m: any) => [m.phone, m]));
    expect(byPhone["+201000000101"].is_friend).toBe(true);
    expect(byPhone["+201000000102"].is_friend).toBe(false);
    expect(byPhone["+201000000103"].is_self).toBe(true);
    // A number nobody has is absent, never an error and never a null row.
    expect(byPhone["+201000000999"]).toBeUndefined();
  });

  it("rejects a bad entry on its own rather than failing the whole call", async () => {
    const me = await newUser();
    const other = await newUser();
    await giveNumber(other.id, "+201000000201");
    const res = await api("/contacts/match", {
      token: me.token,
      body: { phones: ["+201000000201", "01000000202", "+2010000", 42, "+201000000201"] },
    });
    expect(res.status).toBe(200);
    expect(res.body.matched).toBe(1);
    expect(res.body.rejected_count).toBe(3);
    expect(res.body.rejected.map((r: any) => r.index)).toEqual([1, 2, 3]);
    expect(res.body.rejected.every((r: any) => r.reason === "not_e164")).toBe(true);
    // The duplicate is not an error; it is one answer, and it was checked once.
    expect(res.body.checked).toBe(1);
  });

  it("treats a blocked pair as no account, exactly as the single lookup does", async () => {
    const me = await newUser();
    const blocked = await newUser();
    await giveNumber(blocked.id, "+201000000301");
    await env.DB.prepare(`INSERT INTO blocks (user_id, blocked_id, created_at) VALUES (?, ?, ?)`)
      .bind(me.id, blocked.id, now())
      .run();
    const res = await api("/contacts/match", { token: me.token, body: { phones: ["+201000000301"] } });
    expect(res.status).toBe(200);
    expect(res.body.matched).toBe(0);
    expect(res.body.matches).toEqual([]);
    // A block is symmetrical for the other side too, but never hides a person from themselves:
    // the blocked account still finds its own number, marked as itself.
    const back = await api("/contacts/match", { token: blocked.token, body: { phones: ["+201000000301"] } });
    expect(back.body.matched).toBe(1);
    expect(back.body.matches[0].is_self).toBe(true);
  });

  it("bounds the list and needs a token", async () => {
    const me = await newUser();
    const tooMany = Array.from({ length: 301 }, (_, i) => `+2010000${String(i).padStart(5, "0")}`);
    const big = await api("/contacts/match", { token: me.token, body: { phones: tooMany } });
    expect(big.status).toBe(400);
    const empty = await api("/contacts/match", { token: me.token, body: { phones: [] } });
    expect(empty.status).toBe(400);
    const anonymous = await api("/contacts/match", { body: { phones: ["+201000000401"] } });
    expect(anonymous.status).toBe(401);
  });

  it("skips a suspended account", async () => {
    const me = await newUser();
    const gone = await newUser();
    await giveNumber(gone.id, "+201000000501");
    await env.DB.prepare(`UPDATE users SET is_suspended = 1 WHERE id = ?`).bind(gone.id).run();
    const res = await api("/contacts/match", { token: me.token, body: { phones: ["+201000000501"] } });
    expect(res.status).toBe(200);
    expect(res.body.matched).toBe(0);
  });
});
