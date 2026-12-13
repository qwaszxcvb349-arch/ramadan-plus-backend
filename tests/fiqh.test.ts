import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { api, newUser } from "./helpers";
import { normalizeArabic, searchGrounding } from "../src/lib/grounding";

/**
 * بداية المجتهد لابن رشد, one real passage out of the ingested text: the dispute over whether the
 * intention is a condition of wudu, with the schools named as the book names them. It is here so the
 * tests exercise the shape the assistant is supposed to answer in - positions, attributed, from a
 * named book - rather than a sentence written for the test.
 */
const SECTION = "كتاب الوضوء / الباب الثاني";
const PASSAGE = "معقولة المعنى كغسل النجاسة فإنهم لا يختلفون أن العبادة المحضة مفتقرة إلى النية والعبادة المفهومة المعنى غير مفتقرة إلى النية والوضوء فيه شبه من العبادتين ولذلك وقع الخلاف فيه وذلك أنه يجمع عبادة ونظافة والفقه أن ينظر بأيهما هو أقوى شبها فيلحق به المسألة الثانية من الأحكام اختلف الفقهاء في غسل اليد قبل إدخالها في إناء الوضوء فذهب قوم إلى أنه من سنن الوضوء بإطلاق وإن تيقن طهارة اليد وهو مشهور مذهب مالك والشافعي وقيل إنه مستحب للشاك في طهارة يده وهو أيضا مروي عن مالك وقيل إن غسل اليد واجب على المنتبه من النوم وبه قال داود وأصحابه وفرق قوم بين نوم الليل ونوم النهار فأوجبوا ذلك في نوم الليل ولم يوجبوه في نوم النهار وبه قال أحمد فتحصل في ذلك أربعة أقوال 1 قول إنه سنة بإطلاق 2 وقول إنه استحباب للشاك 3 وقول إنه واجب على المنتبه من النوم 4 وقول إنه واجب على المنتبه من نوم الليل دون نوم النهار والسبب في اختلافهم في ذلك اختلافهم في مفهوم الثابت من حديث أبي هريرة";
const BOOK = "بداية المجتهد ونهاية المقتصد";
const AUTHOR = "ابن رشد الحفيد (أبو الوليد محمد بن أحمد بن رشد القرطبي)";

async function seedFiqh() {
  await env.DB.prepare(`DELETE FROM grounding_fiqh`).run();
  await env.DB.prepare(`DELETE FROM grounding_search WHERE kind = 'fiqh'`).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO grounding_fiqh (id, book, author, died, school, section, seq, text, search_text, source, source_url, notice)
     VALUES ('f:00016', ?, ?, 595, 'مقارن: يعرض مذاهب الفقهاء وأدلتهم', ?, 16, ?, ?, 'OpenITI', 'https://openiti.org', 'بداية المجتهد لابن رشد — OpenITI — CC BY-NC-SA 4.0')`,
  )
    .bind(BOOK, AUTHOR, SECTION, PASSAGE, normalizeArabic(`${PASSAGE} ${SECTION} ${BOOK} ${AUTHOR}`))
    .run();
  await env.DB.prepare(`INSERT OR REPLACE INTO grounding_search (doc, kind, body) VALUES ('f:00016', 'fiqh', ?)`)
    .bind(normalizeArabic(`${PASSAGE} ${SECTION} ${BOOK} ${AUTHOR}`))
    .run();
}

beforeAll(async () => {
  await seedFiqh();
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

function stubModel(reply: unknown) {
  fetchMock
    .get("https://api.groq.com")
    .intercept({ path: "/openai/v1/chat/completions", method: "POST" })
    .reply(200, { choices: [{ message: { content: JSON.stringify(reply) } }] });
}

describe("fiqh passages", () => {
  it("is retrieved as its own kind, with the book and the author attached", async () => {
    const found = await searchGrounding(env, "هل النية شرط في الوضوء؟", { embed: null });
    const hit = found.fiqh.find((entry) => entry.id === "f:00016");
    expect(hit).toBeTruthy();
    expect(hit!.type).toBe("fiqh");
    expect(hit!.book).toBe(BOOK);
    expect(hit!.author).toBe(AUTHOR);
    expect(hit!.died).toBe(595);
    expect(hit!.section).toBe(SECTION);
    expect(hit!.credit.required).toBe(true);
    expect(hit!.credit.label).toBe("OpenITI");
    expect(hit!.reference_ar).toContain(SECTION);
  });

  it("is served by the public references endpoint and by id", async () => {
    const search = await api(`/references/search?q=${encodeURIComponent("النية في الوضوء")}&kind=fiqh`);
    expect(search.status).toBe(200);
    expect(search.body.counts.fiqh).toBeGreaterThan(0);
    expect(search.body.quran).toEqual([]);
    expect(search.body.fiqh[0].book).toBe(BOOK);
    expect(search.body.notices.fiqh).toContain("OpenITI");

    const one = await api("/references/f:00016");
    expect(one.status).toBe(200);
    expect(one.body.type).toBe("fiqh");
    expect(one.body.author).toBe(AUTHOR);
    expect(one.body.credit.url).toBe("https://openiti.org");
  });

  it("lets the assistant answer with an attributed position instead of a refusal", async () => {
    stubModel({
      answer:
        "المسألة مختلف فيها: ذكر المصدر أن الفقهاء اختلفوا في النية في الوضوء، فمنهم من جعلها شرطًا ومنهم من لم يجعلها، والخلاف مبني على أن الوضوء فيه شبه من العبادتين. المصدر: بداية المجتهد لابن رشد. والمسألة تحتاج سؤال عالم متخصص.",
      cites: ["f:00016"],
      insufficient: false,
    });
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "هل النية شرط في الوضوء؟" } });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("grounded");
    expect(res.body.sources[0].type).toBe("fiqh");
    expect(res.body.sources[0].book).toBe(BOOK);
    expect(res.body.credits.map((credit: any) => credit.label)).toContain("OpenITI");
    expect(res.body.answer).toContain("بداية المجتهد");
  });
});
