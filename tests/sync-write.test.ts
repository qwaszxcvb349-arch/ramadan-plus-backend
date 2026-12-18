import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

/** What the phone knows: today's deed list, from the same route the app reads. */
async function today(token: string) {
  const res = await api("/daily/today", { token });
  expect(res.status).toBe(200);
  return res.body;
}

describe("writing progress up to the server", () => {
  it("refuses a write with no token", async () => {
    const res = await api("/sync", { method: "POST", body: { events: [{ kind: "fajr_record" }] } });
    expect(res.status).toBe(401);
  });

  it("takes a deed, reads it back, and refuses the replay", async () => {
    const user = await newUser("سالم");
    const day = await today(user.token);
    const deed = day.items[0];

    const write = await api("/sync", {
      method: "POST",
      token: user.token,
      body: { events: [{ client_id: "phone-1-0001", kind: "daily_deed", date: day.date, deed_id: deed.deed_id }] },
    });
    expect(write.status).toBe(200);
    expect(write.body.applied).toHaveLength(1);
    expect(write.body.applied[0].points_awarded).toBe(15);
    expect(write.body.balance).toBe(15);

    // The read-back the app compares against, and the same number in the points route.
    const readBack = await api("/sync", { token: user.token });
    expect(readBack.status).toBe(200);
    expect(readBack.body.points.balance).toBe(15);
    const points = await api("/points", { token: user.token });
    expect(points.body.balance).toBe(15);

    // The deed itself moved too, so the deeds screen is not a second truth.
    const after = await today(user.token);
    expect(after.items.find((i: any) => i.deed_id === deed.deed_id).completed_at).not.toBeNull();

    // The same deed on the same day, replayed with a brand new client id: no second award.
    const replay = await api("/sync", {
      method: "POST",
      token: user.token,
      body: { events: [{ client_id: "phone-1-9999", kind: "daily_deed", date: day.date, deed_id: deed.deed_id }] },
    });
    expect(replay.status).toBe(200);
    expect(replay.body.applied[0].duplicate).toBe(true);
    expect(replay.body.applied[0].points_awarded).toBe(0);
    expect(replay.body.balance).toBe(15);
  });

  it("counts each Quran page once a day, and each new page once", async () => {
    const user = await newUser("سالم");
    const day = await today(user.token);
    const first = await api("/sync", {
      method: "POST",
      token: user.token,
      body: { events: [{ kind: "quran_page", date: day.date, page: 42 }] },
    });
    expect(first.body.balance).toBe(5);
    const same = await api("/sync", {
      method: "POST",
      token: user.token,
      body: { events: [{ kind: "quran_page", date: day.date, page: 42 }] },
    });
    expect(same.body.balance).toBe(5);
    const next = await api("/sync", {
      method: "POST",
      token: user.token,
      body: { events: [{ kind: "quran_page", date: day.date, page: 43 }] },
    });
    expect(next.body.balance).toBe(10);
  });

  it("applies the good events and names the refused ones", async () => {
    const user = await newUser("سالم");
    const day = await today(user.token);
    const res = await api("/sync", {
      method: "POST",
      token: user.token,
      body: {
        events: [
          { kind: "fajr_record", date: day.date },
          { kind: "morning_adhkar", date: day.date },
          { kind: "tasbih_daily", date: day.date },
          { kind: "daily_deed", date: day.date, deed_id: "deed-not-mine" },
          { kind: "daily_deed", date: "2099-01-01", deed_id: day.items[0].deed_id },
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.applied.map((a: any) => a.kind)).toEqual(["fajr_record", "morning_adhkar", "tasbih_daily"]);
    expect(res.body.refused.map((r: any) => r.reason)).toEqual(["not_assigned", "future_date"]);
    // 25 + 10 + 5
    expect(res.body.balance).toBe(40);
  });

  it("refuses a kind it does not know, and never reads an amount from the client", async () => {
    const user = await newUser("سالم");
    const unknown = await api("/sync", { method: "POST", token: user.token, body: { events: [{ kind: "free_money" }] } });
    expect(unknown.status).toBe(400);

    const day = await today(user.token);
    const withAmount = await api("/sync", {
      method: "POST",
      token: user.token,
      body: { events: [{ kind: "fajr_record", date: day.date, amount: 99999, points: 99999 }] },
    });
    expect(withAmount.status).toBe(200);
    // The award is the server's number for a fajr record, whatever the client put in the body.
    expect(withAmount.body.balance).toBe(25);
  });
});
