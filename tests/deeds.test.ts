import { api, newUser } from "./helpers";
import { describe, expect, it } from "vitest";
import { DEED_BY_ID, LIVE_DEEDS, RETIRED_DEEDS, deedsForDay } from "../src/domain/deeds";
import migration from "../schema/migrations/0009_deed_catalogue.sql?raw";

/**
 * The plan's own file, hashed in its canonical form: `id`, `title_ar`, `detail_ar` joined by tabs
 * on one line per deed, lines joined by newlines, no trailing newline. If a word of the catalogue
 * changes, this fails before anything else can.
 */
const CATALOGUE_SHA256 = "b2b3bf9a911d82d64d076148e6054f39f49709ce44fdddb354e31e901b1bbd85";

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface MappingRow {
  old_id: string;
  new_id: string;
  reason: string;
}

/** The rows migration 0009 inserts, read out of the SQL itself so the two cannot drift. */
function mappingRowsFromSql(sql: string): MappingRow[] {
  const rows: MappingRow[] = [];
  const pattern = /\('(deed_\d{2})', '(deed-\d{2})', '([^']*)', '([^']*)', '([^']*)', '([^']*)'\)/g;
  for (const match of sql.matchAll(pattern)) {
    rows.push({ old_id: match[1]!, new_id: match[2]!, reason: match[5]! });
  }
  return rows;
}

describe("the live deed catalogue", () => {
  it("ships exactly 45 deeds with unique deed-NN ids", () => {
    expect(LIVE_DEEDS.length).toBe(45);
    expect(new Set(LIVE_DEEDS.map((d) => d.id)).size).toBe(45);
    for (const deed of LIVE_DEEDS) expect(deed.id).toMatch(/^deed-\d{2}$/);
  });

  it("carries the plan's words byte for byte", async () => {
    const canonical = LIVE_DEEDS.map((d) => `${d.id}\t${d.title_ar}\t${d.description_ar}`).join("\n");
    expect(await sha256(canonical)).toBe(CATALOGUE_SHA256);
  });

  it("has no empty title or detail", () => {
    for (const deed of LIVE_DEEDS) {
      expect(deed.title_ar.trim().length).toBeGreaterThan(0);
      expect(deed.description_ar.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("the retired catalogue", () => {
  it("keeps all 45 deeds, so a row written before the change still renders", () => {
    expect(RETIRED_DEEDS.length).toBe(45);
    for (const deed of RETIRED_DEEDS) expect(deed.id).toMatch(/^deed_\d{2}$/);
  });

  it("shares no id with the live catalogue", () => {
    const live = new Set(LIVE_DEEDS.map((d) => d.id));
    for (const deed of RETIRED_DEEDS) expect(live.has(deed.id)).toBe(false);
  });

  it("points every successor at a live deed, and says why", () => {
    const live = new Map(LIVE_DEEDS.map((d) => [d.id, d]));
    for (const deed of RETIRED_DEEDS) {
      if (deed.successor_id === null) {
        expect(deed.successor_reason).toBeNull();
        continue;
      }
      expect(live.has(deed.successor_id)).toBe(true);
      expect(deed.successor_reason ?? "").not.toBe("");
    }
  });

  it("asserts exactly 21 successors and leaves the other 24 with none", () => {
    const withSuccessor = RETIRED_DEEDS.filter((d) => d.successor_id !== null);
    expect(withSuccessor.length).toBe(21);
    expect(RETIRED_DEEDS.filter((d) => d.successor_id === null).length).toBe(24);
  });

  it("never uses a successor id twice", () => {
    const targets = RETIRED_DEEDS.map((d) => d.successor_id).filter((id): id is string => id !== null);
    expect(new Set(targets).size).toBe(targets.length);
  });

  it("agrees row for row with migration 0009", () => {
    const rows = mappingRowsFromSql(migration);
    expect(rows.length).toBe(21);
    const fromCode = RETIRED_DEEDS.filter((d) => d.successor_id !== null).map((d) => ({
      old_id: d.id,
      new_id: d.successor_id!,
      reason: d.successor_reason!,
    }));
    expect(rows).toEqual(fromCode);
  });
});

describe("deed lookup", () => {
  it("resolves both catalogues, and marks which is which", () => {
    const live = DEED_BY_ID.get("deed-01");
    expect(live).toMatchObject({ retired: false, successor_id: null });
    const retired = DEED_BY_ID.get("deed_15");
    expect(retired).toMatchObject({ retired: true, successor_id: "deed-17" });
    expect(DEED_BY_ID.get("deed_09")).toMatchObject({ retired: true, successor_id: null });
    expect(DEED_BY_ID.get("deed-does-not-exist")).toBeUndefined();
  });
});

describe("daily deed rotation", () => {
  it("assigns 30 distinct deeds per day", () => {
    const today = deedsForDay("user-1", 1);
    expect(today.length).toBe(30);
    expect(new Set(today).size).toBe(30);
  });

  it("assigns only live deeds, never a retired one", () => {
    const live = new Set(LIVE_DEEDS.map((d) => d.id));
    for (const day of [1, 15, 30]) {
      for (const id of deedsForDay("user-retired-check", day)) expect(live.has(id)).toBe(true);
    }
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

describe("the deed catalogue", () => {
  it("returns all 45 live deeds in order, with the server's own names", async () => {
    const user = await newUser("سالم");
    const res = await api("/deeds/catalog", { token: user.token });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(45);
    expect(res.body.items).toHaveLength(45);
    expect(res.body.items[0]).toMatchObject({ deed_id: "deed-01", title_ar: "قراءة صفحة من القرآن", points: 15 });
    expect(res.body.items[44].deed_id).toBe("deed-45");
    // In order, and every id is the live form (a dash), never the retired underscore form.
    expect(res.body.items.map((d: any) => d.deed_id)).toEqual(
      Array.from({ length: 45 }, (_, i) => `deed-${String(i + 1).padStart(2, "0")}`),
    );
    expect(res.body.items.every((d: any) => typeof d.title_ar === "string" && d.title_ar.length > 0)).toBe(true);
  });

  it("is closed to nobody signed in, like the rest of the account's reads", async () => {
    const res = await api("/deeds/catalog");
    expect(res.status).toBe(401);
  });
});
