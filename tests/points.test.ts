import { describe, expect, it } from "vitest";
import { levelFor, nextLevelAt, POINT_VALUES } from "../src/domain/points";
import { api, newUser } from "./helpers";

describe("points engine", () => {
  it("has the award table from the specification", () => {
    expect(POINT_VALUES).toEqual({
      quran_page: 5,
      morning_adhkar: 10,
      evening_adhkar: 10,
      daily_deed: 15,
      wird_complete: 20,
      fajr_record: 25,
      khatma_complete: 200,
      // Added with the sync write path: a day of tasbih, counted once however often it is replayed.
      tasbih_daily: 5,
    });
  });

  it("maps balances to levels at the documented thresholds", () => {
    expect(levelFor(0)).toBe(1);
    expect(levelFor(99)).toBe(1);
    expect(levelFor(100)).toBe(2);
    expect(levelFor(299)).toBe(2);
    expect(levelFor(300)).toBe(3);
    expect(levelFor(10000)).toBe(13);
    expect(nextLevelAt(0)).toBe(100);
    expect(nextLevelAt(10000)).toBeNull();
  });

  it("accumulates awards and keeps the transaction log in step", async () => {
    const user = await newUser("أ");
    await api("/points/events", { token: user.token, body: { kind: "morning_adhkar", source_id: "2026-12-11" } });
    await api("/points/events", { token: user.token, body: { kind: "evening_adhkar", source_id: "2026-12-11" } });
    const summary = await api("/points", { token: user.token });
    expect(summary.body.balance).toBe(20);
    expect(summary.body.level).toBe(1);
    const log = await api("/points/transactions", { token: user.token });
    expect(log.body.items.length).toBe(2);
    expect(log.body.items[0].balance_after).toBe(20);
  });

  it("awards the khatma bonus only once for the same plan", async () => {
    const user = await newUser("أ");
    const first = await api("/points/events", { token: user.token, body: { kind: "khatma_complete", source_id: "plan-1" } });
    const second = await api("/points/events", { token: user.token, body: { kind: "khatma_complete", source_id: "plan-1" } });
    expect(first.body.awarded).toBe(200);
    expect(second.body.awarded).toBe(0);
    expect(second.body.duplicate).toBe(true);
  });
});
