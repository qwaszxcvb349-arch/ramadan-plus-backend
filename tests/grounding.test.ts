import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  HADITH_NOTICE,
  QURAN_NOTICE,
  extractQuotes,
  indexText,
  normalizeArabic,
  queryTokens,
  searchGrounding,
  verifyGroundedAnswer,
} from "../src/lib/grounding";
import * as ingestNormalize from "../scripts/lib/normalize.mjs";

/**
 * The corpus lives in D1 and is written by scripts/ingest-corpus.mjs. These tests load a few
 * real rows copied out of corpus/ so a retrieval result can be compared byte for byte with what
 * the source published.
 */

const QURAN_2_183 = "يَٰٓأَيُّهَا ٱلَّذِينَ ءَامَنُوا۟ كُتِبَ عَلَيْكُمُ ٱلصِّيَامُ كَمَا كُتِبَ عَلَى ٱلَّذِينَ مِن قَبْلِكُمْ لَعَلَّكُمْ تَتَّقُونَ";

const QURAN_2_184 = "أَيَّامًا مَّعْدُودَٰتٍ فَمَن كَانَ مِنكُم مَّرِيضًا أَوْ عَلَىٰ سَفَرٍ فَعِدَّةٌ مِّنْ أَيَّامٍ أُخَرَ وَعَلَى ٱلَّذِينَ يُطِيقُونَهُۥ فِدْيَةٌ طَعَامُ مِسْكِينٍ فَمَن تَطَوَّعَ خَيْرًا فَهُوَ خَيْرٌ لَّهُۥ وَأَن تَصُومُوا۟ خَيْرٌ لَّكُمْ إِن كُنتُمْ تَعْلَمُونَ";

const HADITH_65272 = "عن البراء رضي الله عنه قال: \"كان أصحاب محمد صلى الله عليه وسلم إذا كان الرجل صائمًا فحضر الإفطار فنام قبل أن يفطر لم يأكل ليلته ولا يومه حتى يمسي، وإن قيس بن صِرْمة الأنصاري كان صائمًا، فلما حضر الإفطار أتى امرأته، فقال لها: أعندك طعام؟ قالت: لا، ولكن أنطلق فأطلب لك. وكان يومه يعمل، فغلبته عيناه، فجاءته امرأته، فلما رأته قالت: خيبة لك. فلما انتصف النهار غشي عليه، فذُكر ذلك للنبي صلى الله عليه وسلم فنزلت هذه الآية: {أحل لكم ليلة الصيام الرفث إلى نسائكم} [البقرة: 187] ففرحوا بها فرحًا شديدًا، ونزلت: {وكلوا واشربوا حتى يتبين لكم الخيط الأبيض من الخيط الأسود} [البقرة: 187]\".";

const HADITH_65272_EXPLANATION = "كان الصحابة رضي الله عنهم في في أول ما افتُرِضَ الصيام إذا نام أحدهم قبل أن يُفطر، لا يأكل في هذه الليلة ولا في اليوم التالي إلى الغروب، وإن قيس بن صِرْمة الأنصاري رضي الله عنه كان صائمًا، فلما جاء وقت الإفطار سأل امرأته إن كان عندهم طعام، فأخبرته أنها لا طعام عندها، وقالت: ولكن أذهب فأحضر طعامًا، وكان يعمل في أرضه يومه كله، فغلبه النعاس فنام، فلما رأته امرأته نائمًا قالت له: خيبةً لك، أي خسرانًا، فأصبح صائمًا، ولما انتصف النهار أغمي عليه، فذُكر ذلك للنبي صلى الله عليه وسلم فنزلت هذه الآية: {أحل لكم ليلة الصيام الرفث إلى نسائكم} أي: أحل لكم الليلة التي تصبحون منها صائمين الرفث وهو الجماع، ولما صار الجماع هنا حلالا بعد أن كان حرامًا كان الأكل والشرب بطريق الأولى، فلذلك فرحوا بنزولها وفهموا منها الرخصة، ونزلت: {وكلوا واشربوا حتى يتبين لكم الخيط الأبيض من الخيط الأسود} أي كلوا واشربوا جميع الليل حتى يتبين لكم بياض الصبح من سواد الليل، فجاءت الرخصة بالأكل والجماع في ليلة الصيام بعد أن كان محرمًا.";

const QURAN_FIXTURES = [
  { id: "q:2:183", surah: 2, ayah: 183, surah_name: "البقرة", text: QURAN_2_183 },
  { id: "q:2:184", surah: 2, ayah: 184, surah_name: "البقرة", text: QURAN_2_184 },
];

const HADITH_FIXTURES = [
  {
    id: "h:65272",
    hadeeth_enc_id: "65272",
    collection: "صحيح البخاري",
    number: "1915",
    grade: "صحيح",
    attribution: "رواه البخاري",
    text: HADITH_65272,
    explanation: HADITH_65272_EXPLANATION,
  },
];

beforeAll(async () => {
  await env.DB.prepare("DELETE FROM grounding_search").run();
  await env.DB.prepare("DELETE FROM grounding_quran").run();
  await env.DB.prepare("DELETE FROM grounding_hadith").run();

  for (const ayah of QURAN_FIXTURES) {
    await env.DB.prepare(
      `INSERT INTO grounding_quran (id, surah, ayah, surah_name, text, search_text, source, source_url, notice)
       VALUES (?, ?, ?, ?, ?, ?, 'Tanzil Project', 'https://tanzil.net', ?)`,
    )
      .bind(ayah.id, ayah.surah, ayah.ayah, ayah.surah_name, ayah.text, indexText(ayah.text), QURAN_NOTICE)
      .run();
    await env.DB.prepare("INSERT INTO grounding_search (doc, kind, body) VALUES (?, 'quran', ?)")
      .bind(ayah.id, indexText(ayah.text))
      .run();
  }

  for (const hadith of HADITH_FIXTURES) {
    const body = indexText(`${hadith.text} ${hadith.explanation}`);
    await env.DB.prepare(
      `INSERT INTO grounding_hadith (id, hadeeth_enc_id, collection, number, grade, attribution, text, explanation,
                                     search_text, reference, source, source_url, notice)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'HadeethEnc.com', 'https://hadeethenc.com', ?)`,
    )
      .bind(
        hadith.id,
        hadith.hadeeth_enc_id,
        hadith.collection,
        hadith.number,
        hadith.grade,
        hadith.attribution,
        hadith.text,
        hadith.explanation,
        body,
        HADITH_NOTICE,
      )
      .run();
    await env.DB.prepare("INSERT INTO grounding_search (doc, kind, body) VALUES (?, 'hadith', ?)")
      .bind(hadith.id, body)
      .run();
  }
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

  it("returns the stored text byte for byte, with its grade and credit", async () => {
    const result = await searchGrounding(env, "الصيام والإفطار");
    const hit = result.hadith.find((row) => row.id === "h:65272");
    expect(hit).toBeDefined();
    expect(hit!.text).toBe(HADITH_65272);
    expect(hit!.grade).toBe("صحيح");
    expect(hit!.collection).toBe("صحيح البخاري");
    expect(hit!.number).toBe("1915");
    expect(hit!.notice).toBe(HADITH_NOTICE);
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
    expect(body.notices.quran).toContain("tanzil.net");
    expect(body.notices.hadith).toContain("HadeethEnc.com");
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
    expect(outcome).toEqual({ ok: true, answer: decline, sources: [] });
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
