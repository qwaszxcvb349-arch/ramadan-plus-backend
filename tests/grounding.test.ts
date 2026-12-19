import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  HADITH_NOTICE,
  QURAN_NOTICE,
  extractQuotes,
  indexText,
  matchForms,
  normalizeArabic,
  queryTokens,
  searchGrounding,
  verifyGroundedAnswer,
} from "../src/lib/grounding";
import * as ingestNormalize from "../scripts/lib/normalize.mjs";
import {
  HADITH_4525,
  HADITH_65272,
  HADITH_65272_EXPLANATION,
  QURAN_2_183,
  QURAN_2_184,
  seedGrounding,
} from "./grounding-fixture";

beforeAll(async () => {
  await seedGrounding();
});

describe("normalisation", () => {
  it("matches the copy the corpus was ingested with", () => {
    const samples = [
      "الصِّيَامُ فِي رَمَضَانَ",
      "إِنَّمَا الأَعْمَالُ بِالنِّيَّاتِ",
      "سُورَةُ البَقَرَةِ، آيَة ١٨٣؟",
      "ٱلصِّيَامُ",
      "  مَا   حُكْمُ   الْمَرِيضِ  ",
    ];
    for (const sample of samples) {
      expect(normalizeArabic(sample)).toBe(ingestNormalize.normalizeArabic(sample));
      expect(indexText(sample)).toBe(ingestNormalize.indexText(sample));
      expect(queryTokens(sample)).toEqual(ingestNormalize.queryTokens(sample));
      for (const token of normalizeArabic(sample).split(" ")) {
        expect(matchForms(token)).toEqual(ingestNormalize.matchForms(token));
      }
    }
  });

  it("drops the words that carry no subject", () => {
    expect(queryTokens("ما حكم صيام المريض في رمضان")).toEqual(["حكم", "صيام", "المريض", "رمضان"]);
  });
});

describe("retrieval", () => {
  it("finds the ayah about fasting when the question is about fasting while ill", async () => {
    const result = await searchGrounding(env, "ما حكم صيام المريض في رمضان");
    const ids = result.quran.map((hit) => hit.id);
    expect(ids).toContain("q:2:183");
    expect(ids).toContain("q:2:184");
  });

  it("finds the hadith that answers the question even when the wording differs", async () => {
    // «ناسيًا» in the question, «نسي» in the hadith. Only the folded form connects them, and this
    // case is the reason the stemmer exists.
    const result = await searchGrounding(env, "ما حكم من أفطر ناسيا في رمضان؟");
    expect(result.hadith.map((hit) => hit.id)).toContain("h:4525");
    expect(HADITH_4525).not.toContain("ناسيا");
  });

  it("returns the stored text byte for byte, with its grade and credit", async () => {
    const result = await searchGrounding(env, "الصيام والإفطار");
    const hit = result.hadith.find((row) => row.id === "h:65272");
    expect(hit).toBeDefined();
    expect(hit!.text).toBe(HADITH_65272);
    expect(hit!.grade).toBe("صحيح");
    expect(hit!.collection).toBe("صحيح البخاري");
    expect(hit!.number).toBe("1915");
    expect(hit!.notice).toBe(HADITH_NOTICE);
    expect(hit!.reference_ar).toBe("صحيح البخاري، حديث 1915");
    // The licence lives in a field the client cannot omit: it is not a footnote in prose.
    expect(hit!.credit).toEqual({
      required: true,
      label: "HadeethEnc.com",
      url: "https://hadeethenc.com",
      notice: HADITH_NOTICE,
    });
  });

  it("returns nothing at all when the corpus has nothing on the subject", async () => {
    const result = await searchGrounding(env, "كيف أبرمج تطبيق أندرويد بالكوتلن");
    expect(result.quran).toHaveLength(0);
    expect(result.hadith).toHaveLength(0);
  });
});

describe("GET /v1/references/search", () => {
  it("returns a reference the app can render, with the notice the licence requires", async () => {
    const res = await SELF.fetch("https://example.com/v1/references/search?q=" + encodeURIComponent("صيام المريض"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const ayah = body.quran.find((row: any) => row.id === "q:2:184");
    expect(ayah).toBeDefined();
    expect(ayah.text).toBe(QURAN_2_184);
    expect(ayah.surah_name).toBe("البقرة");
    expect(ayah.source_url).toBe("https://tanzil.net");
    expect(ayah.reference_ar).toBe("سورة البقرة، الآية 184");
    expect(ayah.credit).toEqual({ required: true, label: "Tanzil Project", url: "https://tanzil.net", notice: QURAN_NOTICE });
    expect(body.credits.length).toBeGreaterThan(0);
    expect(body.credits[0].required).toBe(true);
  });

  it("refuses an empty question", async () => {
    const res = await SELF.fetch("https://example.com/v1/references/search?q=");
    expect(res.status).toBe(400);
  });

  it("serves one stored reference by id", async () => {
    const res = await SELF.fetch("https://example.com/v1/references/q:2:183");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.text).toBe(QURAN_2_183);
  });

  it("stops a script pulling the corpus through the search endpoint, per IP", async () => {
    const ip = "203.0.113.77";
    const windowSeconds = 60;
    // The counter is per fixed window; seed it near the limit rather than firing 120 requests,
    // and wait out a window that is about to roll over so the test cannot straddle two of them.
    const elapsed = (Date.now() / 1000) % windowSeconds;
    if (elapsed > 50) await new Promise((r) => setTimeout(r, (windowSeconds - elapsed + 1) * 1000));
    const windowStart = Math.floor(Date.now() / 1000 / windowSeconds) * windowSeconds;
    await env.DB.prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 119)
       ON CONFLICT(key, window_start) DO UPDATE SET count = 119`,
    )
      .bind(`references-ip:${ip}`, windowStart)
      .run();

    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await SELF.fetch("https://example.com/v1/references/search?q=" + encodeURIComponent("صيام"), {
        headers: { "cf-connecting-ip": ip },
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 429, 429]);

    // A different address is unaffected.
    const other = await SELF.fetch("https://example.com/v1/references/search?q=" + encodeURIComponent("صيام"), {
      headers: { "cf-connecting-ip": "203.0.113.78" },
    });
    expect(other.status).toBe(200);
  });

  it("404s for a reference that is not stored", async () => {
    const res = await SELF.fetch("https://example.com/v1/references/h:999999");
    expect(res.status).toBe(404);
  });
});

describe("the guard", () => {
  it("refuses a hadith the corpus does not contain, even when the reference is real", async () => {
    // The failure this whole design exists to prevent: a confident, plausible, invented hadith.
    const fabricated = {
      answer: "قال النبي ﷺ: «من قرأ سورة الإخلاص يوم الجمعة بنى الله له قصرا في الجنة» رواه البخاري.",
      cites: ["h:65272"],
      insufficient: false,
    };
    const outcome = await verifyGroundedAnswer(env, fabricated, { candidates: ["h:65272"] });
    expect(outcome).toEqual({ ok: false, reason: "quote_not_in_corpus", detail: expect.any(String) });
  });

  it("re-attributes a correct quotation to the offered source that contains it", async () => {
    // The model quoted 2:184's words but typed 2:183 next to them. The words are one of the
    // offered sources' own, so the citation is corrected to that source instead of refusing.
    const misCited = {
      answer: "يقول الله تعالى: «فمن كان منكم مريضا أو على سفر فعدة من أيام أخر».",
      cites: ["q:2:183"],
      insufficient: false,
    };
    const outcome = await verifyGroundedAnswer(env, misCited, { candidates: ["q:2:183", "q:2:184"] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.sources.map((source) => source.id).sort()).toEqual(["q:2:183", "q:2:184"]);
    const attributed = outcome.sources.find((source) => source.id === "q:2:184")!;
    expect(attributed.text).toBe(QURAN_2_184);
  });

  it("still refuses the invented hadith when the quotation is in none of the offered sources", async () => {
    // Re-attribution must never rescue a fabrication, even with every source in front of it.
    const fabricated = {
      answer: "قال النبي ﷺ: «من قرأ سورة الإخلاص يوم الجمعة بنى الله له قصرا في الجنة» رواه البخاري.",
      cites: ["h:65272"],
      insufficient: false,
    };
    const outcome = await verifyGroundedAnswer(env, fabricated, {
      candidates: ["h:65272", "h:4525", "q:2:183", "q:2:184"],
    });
    expect(outcome).toEqual({ ok: false, reason: "quote_not_in_corpus", detail: expect.any(String) });
  });

  it("does not re-attribute to a source that was not offered for this question", async () => {
    const ambiguous = {
      answer: "قال الله تعالى: «إن كنتم تعلمون».",
      cites: ["q:2:183"],
      insufficient: false,
    };
    const outcome = await verifyGroundedAnswer(env, ambiguous, { candidates: ["q:2:183"] });
    // 2:184 contains these words, but it was not offered for this question, so the guard does not
    // reach for it: re-attribution never searches beyond what retrieval put in front of the model.
    expect(outcome.ok).toBe(false);
    expect(outcome).toMatchObject({ reason: "quote_not_in_corpus" });
  });

  it("replaces a quotation that dropped a word with the source's own text", async () => {
    // The model quoted 2:184 but left out «منكم». The person must still see the verse itself.
    const dropped = {
      answer: "قال الله تعالى: «فمن كان مريضا أو على سفر فعدة من أيام أخر»، فالمريض يفطر ويقضي.",
      cites: ["q:2:184"],
      insufficient: false,
    };
    const outcome = await verifyGroundedAnswer(env, dropped, { candidates: ["q:2:184", "q:2:183"] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.answer).toContain(QURAN_2_184);
    expect(outcome.answer).not.toContain("فمن كان مريضا أو على سفر فعدة من أيام أخر");
    expect(outcome.answer).toContain("فالمريض يفطر ويقضي");
  });

  it("serves the verse the model actually quoted, not the model's rendering of it", async () => {
    const misCited = {
      answer: "قال الله تعالى: «فمن كان منكم مريضا أو على سفر فعدة من أيام أخر».",
      cites: ["q:2:183"],
      insufficient: false,
    };
    const outcome = await verifyGroundedAnswer(env, misCited, { candidates: ["q:2:183", "q:2:184"] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.answer).toContain(QURAN_2_184);
    expect(outcome.answer).not.toContain("فمن كان منكم مريضا أو على سفر فعدة من أيام أخر");
    expect(outcome.sources.map((source) => source.id)).toContain("q:2:184");
  });

  it("refuses a quotation that resolves to no offered source, even with a single citation", async () => {
    const invented = {
      answer: "قال النبي ﷺ: «من صلى ركعتين في ليلة القدر غفر الله له ما تقدم من ذنبه».",
      cites: ["h:65272"],
      insufficient: false,
    };
    const outcome = await verifyGroundedAnswer(env, invented, { candidates: ["h:65272", "h:4525", "q:2:183"] });
    expect(outcome).toEqual({ ok: false, reason: "quote_not_in_corpus", detail: expect.any(String) });
  });

  it("refuses a citation that is not in the corpus", async () => {
    const outcome = await verifyGroundedAnswer(
      env,
      { answer: "الصيام مكتوب على المسلمين.", cites: ["h:999999"], insufficient: false },
      { candidates: ["h:999999"] },
    );
    expect(outcome).toEqual({ ok: false, reason: "unknown_cite", detail: "h:999999" });
  });

  it("refuses a citation the retrieval never offered", async () => {
    const outcome = await verifyGroundedAnswer(
      env,
      { answer: "الصيام مكتوب على المسلمين.", cites: ["q:2:183"], insufficient: false },
      { candidates: ["h:65272"] },
    );
    expect(outcome).toEqual({ ok: false, reason: "cite_not_offered", detail: "q:2:183" });
  });

  it("refuses an answer with no citations", async () => {
    const outcome = await verifyGroundedAnswer(env, { answer: "الصيام مكتوب.", cites: [], insufficient: false });
    expect(outcome).toEqual({ ok: false, reason: "no_cites" });
  });

  it("refuses a malformed answer instead of guessing", async () => {
    const outcome = await verifyGroundedAnswer(env, { answer: "الصيام مكتوب.", cites: ["q:2:183"] });
    expect(outcome.ok).toBe(false);
    expect(outcome).toMatchObject({ reason: "malformed" });
  });

  it("accepts a grounded answer and copies the source text itself", async () => {
    const outcome = await verifyGroundedAnswer(
      env,
      {
        answer:
          "الصيام مكتوب على المسلمين، ومن كان مريضا فعليه عدة من أيام أخر. قال الله تعالى: «كتب عليكم الصيام كما كتب على الذين من قبلكم لعلكم تتقون».",
        cites: ["q:2:183"],
        insufficient: false,
      },
      { candidates: ["q:2:183", "q:2:184", "h:65272"] },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.sources).toHaveLength(1);
    expect(outcome.sources[0]!.type).toBe("quran");
    expect(outcome.sources[0]!.text).toBe(QURAN_2_183);
  });

  it("accepts a quote from the source's own explanation, since that is their text too", async () => {
    const firstSentence = HADITH_65272_EXPLANATION.split("،")[0]!.trim();
    const outcome = await verifyGroundedAnswer(
      env,
      { answer: `كما ورد في شرحهم: «${firstSentence}».`, cites: ["h:65272"], insufficient: false },
      { candidates: ["h:65272"] },
    );
    expect(outcome.ok).toBe(true);
  });

  it("accepts an honest decline with no sources", async () => {
    const decline = "مالقيتش مصدر ثابت أقدر أرجع له في المسألة دي.";
    const outcome = await verifyGroundedAnswer(env, { answer: decline, cites: [], insufficient: true });
    // `refusal: true` is the flag the assistant turns into status "declined": the answer is a
    // refusal, and it carries no sources by construction.
    expect(outcome).toEqual({ ok: true, answer: decline, sources: [], refusal: true });
  });
});

describe("quote extraction", () => {
  it("takes the quoted spans and ignores the rest of the prose", () => {
    const quotes = extractQuotes("قال تعالى: «كتب عليكم الصيام» ثم أكمل الحديث.");
    expect(quotes).toEqual([normalizeArabic("كتب عليكم الصيام")]);
  });

  it("ignores a quote too short to be a quotation", () => {
    expect(extractQuotes("قال «الصيام» فقط")).toEqual([]);
  });
});

describe("a one-word quotation", () => {
  it("is emphasis, not a citation, and does not sink the answer", async () => {
    // Measured live: «ما هو أفضل وقت للسحور؟» was refused because the model wrote «مفضلا» in
    // quotation marks. One word cannot put words in a source's mouth.
    const result = await verifyGroundedAnswer(
      env,
      {
        answer: "الصيام «مفضلا» في رمضان، وقال الله تعالى: «كتب عليكم الصيام كما كتب على الذين من قبلكم».",
        cites: ["q:2:183"],
        insufficient: false,
      },
      { candidates: ["q:2:183"] },
    );
    expect(result.ok).toBe(true);
    expect(result.ok && result.answer).not.toContain("«مفضلا»");
    expect(result.ok && result.sources.map((s) => s.id)).toEqual(["q:2:183"]);
  });

  it("still refuses a two-word quotation that is not in the corpus", async () => {
    const result = await verifyGroundedAnswer(
      env,
      { answer: "قال: «الصوم صحة» وهذا في المصدر.", cites: ["q:2:183"], insufficient: false },
      { candidates: ["q:2:183"] },
    );
    expect(result.ok).toBe(false);
  });
});
