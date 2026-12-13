import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { normalizeArabic, searchGrounding } from "../src/lib/grounding";
import { api } from "./helpers";

/**
 * The surah facts are a table, not scripture: 114 rows built from the Tanzil metadata the Quran text
 * already came from. These tests hold the two things that matter - the fact is retrievable for the
 * questions people actually ask, and it is a fact rather than a verse.
 */
async function seedSurah(surah: number, name: string, ayas: number, text: string) {
  const id = `s:${surah}`;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO grounding_surah (id, surah, name_ar, ayas, place, text, search_text, source, source_url, notice)
     VALUES (?, ?, ?, ?, '', ?, ?, 'Tanzil Project', 'https://tanzil.net', 'notice')`,
  )
    .bind(id, surah, name, ayas, text, normalizeArabic(text))
    .run();
  await env.DB.prepare(`DELETE FROM grounding_search WHERE doc = ?`).bind(id).run();
  await env.DB.prepare(`INSERT INTO grounding_search (doc, kind, body) VALUES (?, 'surah', ?)`)
    .bind(id, text.replace(/[أإآ]/g, "ا"))
    .run();
  return id;
}

describe("surah facts", () => {
  it("is retrievable for a verse-count question, and is not a verse", async () => {
    await seedSurah(
      2,
      "البقرة",
      286,
      "سورة البقرة هي السورة رقم 2 في ترتيب المصحف، وعدد آياتها 286 آية. وهي أطول سور القرآن الكريم عددًا للآيات.",
    );
    const found = await searchGrounding(env, "كم عدد آيات سورة البقرة؟", { embed: null });
    const fact = found.surah.find((hit) => hit.id === "s:2");
    expect(fact).toBeTruthy();
    expect(fact!.type).toBe("surah");
    expect(fact!.ayas).toBe(286);
    expect(fact!.reference_ar).toBe("سورة البقرة");
    expect(fact!.credit.required).toBe(true);
    expect(fact!.text).toContain("286");
  });

  it("is exposed as its own kind on the public references endpoint", async () => {
    await seedSurah(
      2,
      "البقرة",
      286,
      "سورة البقرة هي السورة رقم 2 في ترتيب المصحف، وعدد آياتها 286 آية. وهي أطول سور القرآن الكريم عددًا للآيات.",
    );
    const search = await api(`/references/search?q=${encodeURIComponent("عدد آيات سورة البقرة")}&kind=surah`);
    expect(search.status).toBe(200);
    expect(search.body.counts.surah).toBeGreaterThan(0);
    expect(search.body.quran).toEqual([]);
    expect(search.body.hadith).toEqual([]);
    expect(search.body.surah[0].ayas).toBe(286);
    expect(search.body.notices.surah).toBeTruthy();

    const one = await api("/references/s:2");
    expect(one.status).toBe(200);
    expect(one.body.type).toBe("surah");
    expect(one.body.ayas).toBe(286);
    expect(one.body.credit.required).toBe(true);
  });

  it("answers the longest-surah question from the fact rather than from a verse", async () => {
    await seedSurah(
      2,
      "البقرة",
      286,
      "سورة البقرة هي السورة رقم 2 في ترتيب المصحف، وعدد آياتها 286 آية. وهي أطول سور القرآن الكريم عددًا للآيات.",
    );
    const found = await searchGrounding(env, "ما أطول سورة في القرآن الكريم؟", { embed: null });
    expect(found.surah.some((hit) => hit.id === "s:2")).toBe(true);
  });
});
