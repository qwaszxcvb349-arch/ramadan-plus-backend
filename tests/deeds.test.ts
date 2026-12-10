import { describe, expect, it } from "vitest";
import { DEEDS, deedsForDay } from "../src/domain/deeds";

describe("daily deed rotation", () => {
  it("ships exactly 45 deeds with unique ids", () => {
    expect(DEEDS.length).toBe(45);
    expect(new Set(DEEDS.map((d) => d.id)).size).toBe(45);
  });

  it("assigns 30 distinct deeds per day", () => {
    const today = deedsForDay("user-1", 1);
    expect(today.length).toBe(30);
    expect(new Set(today).size).toBe(30);
  });

  it("is deterministic for the same user and day, across calls", () => {
    expect(deedsForDay("user-abc", 7)).toEqual(deedsForDay("user-abc", 7));
  });

  it("covers all 45 deeds within three days before repeating any", () => {
    const seen = new Set<string>();
    for (const day of [1, 2, 3]) for (const id of deedsForDay("user-xyz", day)) seen.add(id);
    expect(seen.size).toBe(45);
  });

  it("gives different users different rotations", () => {
    expect(deedsForDay("user-a", 1)).not.toEqual(deedsForDay("user-b", 1));
  });
});
