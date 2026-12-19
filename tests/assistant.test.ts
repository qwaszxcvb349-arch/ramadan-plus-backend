import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SELF, env, fetchMock } from "cloudflare:test";
import { api, newUser } from "./helpers";
import { QURAN_2_183, seedGrounding } from "./grounding-fixture";

/** What a model writes when it copies a verse out of the candidate list: no diacritics. */
const QUOTE = "كتب عليكم الصيام كما كتب على الذين من قبلكم";
const GROUNDED_REPLY = {
  answer: `الصيام مكتوب على المسلمين، وقال الله تعالى: «${QUOTE}». والمسألة في المرض تفصيلها يحتاج سؤال عالم.`,
  cites: ["q:2:183"],
  insufficient: false,
};

beforeAll(async () => {
  await seedGrounding();
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

// The cache outlives a test, and a grounded answer stored by one test turns the next one into a
// cache hit that never reaches the model. Each test starts with an empty cache.
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM assistant_cache").run();
});

function stubModel(reply: unknown, onRequest?: (body: string) => void, times = 1) {
  // One interceptor per expected call, because this mock insists every one it was given is used.
  // A refused answer now costs a second call: the repair attempt.
  for (let i = 0; i < times; i += 1) {
    fetchMock
      .get("https://api.groq.com")
      .intercept({
        path: "/openai/v1/chat/completions",
        method: "POST",
        body: (b: string) => {
          onRequest?.(String(b));
          return true;
        },
      })
      .reply(200, { choices: [{ message: { content: typeof reply === "string" ? reply : JSON.stringify(reply) } }] });
  }
}

describe("assistant", () => {
  it("answers from a stored source and carries its text and credit", async () => {
    stubModel(GROUNDED_REPLY);
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ما حكم صيام المريض في رمضان؟" } });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("grounded");
    expect(res.body.decline_reason).toBeNull();
    expect(res.body.sources).toHaveLength(1);
    const source = res.body.sources[0];
    expect(source.id).toBe("q:2:183");
    // The server copied this, the model did not write it.
    expect(source.text).toBe(QURAN_2_183);
    expect(source.reference_ar).toBe("سورة البقرة، الآية 183");
    expect(source.credit.required).toBe(true);
    expect(source.credit.url).toBe("https://tanzil.net");
    expect(res.body.credits).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain("test-groq-key");
  });

  it("sends the retrieved sources to the model and nothing it could invent from", async () => {
    let seen = "";
    stubModel(GROUNDED_REPLY, (body) => {
      seen = body;
    });
    const user = await newUser("أ");
    await api("/assistant/ask", { token: user.token, body: { question: "ما حكم الصيام للمريض في رمضان؟" } });
    expect(seen).toContain("q:2:183");
    expect(seen).toContain("المصادر المتاحة");
  });

  it("refuses an answer the corpus does not support, and says so as a decline", async () => {
    stubModel({
      answer: "قال النبي ﷺ: «من قرأ سورة الإخلاص يوم الجمعة بنى الله له قصرا في الجنة» رواه البخاري.",
      cites: ["q:2:183"],
      insufficient: false,
    }, undefined, 2);
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ما فضل الصيام في رمضان؟" } });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("declined");
    expect(res.body.decline_reason).toBe("unverified");
    expect(res.body.sources).toEqual([]);
    expect(res.body.answer).toContain("مش قادر أجاوب على السؤال ده من مصدر موثوق");
  });

  it("never dresses a refusal as a grounded answer, even when the model cites a source", async () => {
    // This is the failure the build agent found live: a refusal, two cited sources, status grounded,
    // confidence high. The app would have shown it as a sourced answer.
    stubModel({
      answer: "لم أجد في المصادر المرفقة وقتًا محددًا لصلاة الفجر في القاهرة. والمسألة تحتاج سؤال عالم.",
      cites: ["q:2:183"],
      insufficient: false,
    }, undefined, 2);
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ما وقت صلاة الفجر في القاهرة؟" } });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("declined");
    expect(res.body.confidence).toBe("limited");
    expect(res.body.sources).toEqual([]);
    expect(res.body.decline_reason).toBe("insufficient");
    // Retrieval did find something: the corpus has material, the answer still could not be built.
    expect(res.body.retrieval_found).toBeGreaterThan(0);
  });

  it("reports how many sources retrieval found, so the two kinds of answer are distinguishable", async () => {
    // A general question is answered with `retrieval_found: 0` and `sourced: false`; the app can
    // tell that apart from a grounded answer without reading the text.
    stubModel({ kind: "general", answer: "القاهرة هي عاصمة مصر.", cites: [], insufficient: false });
    const user = await newUser("أ");
    const general = await api("/assistant/ask", { token: user.token, body: { question: "ايه عاصمة مصر؟" } });
    expect(general.body.status).toBe("general");
    expect(general.body.retrieval_found).toBeGreaterThanOrEqual(0);
    expect(general.body.sources).toEqual([]);
    expect(general.body.sourced).toBe(false);
  });

  it("answers a question that is not religious from the model, and says there is no source", async () => {
    // The corpus has nothing for this, and it used to be refused for that reason. A general
    // question is not a missing source: it is a different kind of question.
    stubModel({ kind: "general", answer: "القاهرة هي عاصمة مصر.", cites: [], insufficient: false });
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ايه عاصمة مصر؟" } });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("general");
    expect(res.body.sourced).toBe(false);
    expect(res.body.sources).toEqual([]);
    expect(res.body.credits).toEqual([]);
    expect(res.body.decline_reason).toBeNull();
    expect(res.body.answer).toContain("القاهرة");
    expect(res.body.disclaimer_ar).toContain("مش من مصدر شرعي");
  });

  it("drops a general answer that cites scripture anyway", async () => {
    stubModel({ kind: "general", answer: "عاصمة مصر هي القاهرة، وقال الله في سورة البقرة عن ذلك.", cites: [], insufficient: false });
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ايه عاصمة فرنسا؟" } });
    expect(res.body.status).toBe("declined");
    expect(res.body.sources).toEqual([]);
    expect(res.body.answer).not.toContain("البقرة");
  });

  it("still refuses a religious question the corpus cannot answer, and never calls it general", async () => {
    stubModel({ kind: "religious", answer: "لا أعرف.", cites: [], insufficient: true }, undefined, 2);
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ما حكم صيام الحامل في رمضان؟" } });
    expect(res.body.status).toBe("declined");
    expect(res.body.sources).toEqual([]);
    expect(res.body.decline_reason).toBe("insufficient");
  });

  it("returns 503, not a fake answer, when the provider fails", async () => {
    fetchMock
      .get("https://api.groq.com")
      .intercept({ path: "/openai/v1/chat/completions", method: "POST" })
      .reply(500, { error: "upstream down" });

    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ما حكم الصيام في السفر؟" } });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("assistant_unavailable");
    expect(res.body.error.message).toContain("المساعد الذكي مش متاح دلوقتي");
    expect(res.body.error.message).toContain("جرّب تاني بعدين");
  });

  it("stops the whole service at the daily cap and says so in the app's words", async () => {
    const dayStart = Math.floor(Date.now() / 1000 / 86400) * 86400;
    await env.DB.prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES ('assistant-global', ?, 100000)
       ON CONFLICT(key, window_start) DO UPDATE SET count = excluded.count`,
    )
      .bind(dayStart)
      .run();
    try {
      const user = await newUser("أ");
      const res = await api("/assistant/ask", { token: user.token, body: { question: "سؤال قصير" } });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("assistant_unavailable");
      expect(res.body.error.message).toContain("المساعد مشغول دلوقتي");
    } finally {
      await env.DB.prepare(`DELETE FROM rate_limits WHERE key = 'assistant-global'`).run();
    }
  });

  it("sends the earlier exchange back to the model so a follow-up makes sense", async () => {
    stubModel(GROUNDED_REPLY);
    const user = await newUser("أ");
    const first = await api("/assistant/ask", { token: user.token, body: { question: "ما أول ما يجب تعلمه عن الصيام؟" } });
    expect(first.status).toBe(200);
    expect(first.body.context_turns).toBe(0);

    let seen = "";
    stubModel(GROUNDED_REPLY, (body) => {
      seen = body;
    });
    const second = await api("/assistant/ask", { token: user.token, body: { question: "وما حكم الصيام في المرض؟" } });
    expect(second.status).toBe(200);
    expect(second.body.context_turns).toBe(1);
    // The previous question and answer must be in the prompt, or the follow-up is meaningless.
    expect(seen).toContain("ما أول ما يجب تعلمه عن الصيام؟");
    expect(seen).toContain("وما حكم الصيام في المرض؟");
  });

  it("does not pay twice for the same question in the same context", async () => {
    stubModel(GROUNDED_REPLY);
    const a = await newUser("أ");
    const b = await newUser("ب");
    const question = "ما حكم الصيام للمسافر؟";
    const one = await api("/assistant/ask", { token: a.token, body: { question } });
    expect(one.status).toBe(200);
    expect(one.body.cached).toBe(false);
    // Same question, same (empty) context, different person: served from storage, no model call.
    const two = await api("/assistant/ask", { token: b.token, body: { question } });
    expect(two.status).toBe(200);
    expect(two.body.cached).toBe(true);
    expect(two.body.answer).toBe(one.body.answer);
    expect(two.body.status).toBe(one.body.status);
    expect(two.body.credits).toEqual(one.body.credits);
  });

  it("never replays a stored answer that claims grounding without a source", async () => {
    // A row from before grounding existed: status grounded, no sources. It must be re-answered,
    // not served as if the text came from the corpus.
    const { cacheKey } = await import("../src/routes/assistant");
    const question = "ما حكم الصيام في رمضان للمسافر؟";
    const key = await cacheKey(question, []);
    await env.DB.prepare(
      `INSERT OR REPLACE INTO assistant_cache (question_key, answer, sources, confidence, status, created_at)
       VALUES (?, ?, '[]', 'high', 'grounded', ?)`,
    )
      .bind(key, "إجابة قديمة بلا مصدر", new Date().toISOString())
      .run();
    stubModel(GROUNDED_REPLY);
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question } });
    expect(res.status).toBe(200);
    expect(res.body.cached).toBe(false);
    expect(res.body.answer).not.toBe("إجابة قديمة بلا مصدر");
    expect(res.body.sources.length).toBeGreaterThan(0);
  });

  it("re-asks a question the corpus once could not answer instead of replaying the refusal", async () => {
    // The corpus grows: surah facts, a fiqh book. A stored decline would keep saying "nothing here"
    // for a month after the answer arrived, so a declined row must be treated as a cache miss.
    const { cacheKey } = await import("../src/routes/assistant");
    const question = "ما حكم الصيام للمسافر؟";
    const key = await cacheKey(question, []);
    await env.DB.prepare(
      `INSERT OR REPLACE INTO assistant_cache (question_key, answer, sources, confidence, status, decline_reason, created_at)
       VALUES (?, ?, '[]', 'limited', 'declined', 'insufficient', ?)`,
    )
      .bind(key, "مش قادر أجاوب على السؤال ده من مصدر موثوق.", new Date().toISOString())
      .run();
    stubModel(GROUNDED_REPLY);
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question } });
    expect(res.status).toBe(200);
    expect(res.body.cached).toBe(false);
    expect(res.body.status).toBe("grounded");
    expect(res.body.answer).not.toBe("مش قادر أجاوب على السؤال ده من مصدر موثوق.");
  });

  it("does not store a decline, so the next person with the same question is answered fresh", async () => {
    const { cacheKey } = await import("../src/routes/assistant");
    stubModel({ kind: "religious", answer: "لا أعرف.", cites: [], insufficient: true }, undefined, 2);
    const question = "ما حكم صيام الحامل في رمضان؟";
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question } });
    expect(res.body.status).toBe("declined");
    const key = await cacheKey(question, []);
    const row = await env.DB.prepare(`SELECT status FROM assistant_cache WHERE question_key = ?`).bind(key).first();
    expect(row).toBeNull();
  });

  it("does not store a general answer as if it were grounded", async () => {
    const { cacheKey } = await import("../src/routes/assistant");
    stubModel({ kind: "general", answer: "باريس هي عاصمة فرنسا.", cites: [], insufficient: false });
    const question = "ما هي عاصمة فرنسا؟";
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question } });
    expect(res.body.status).toBe("general");
    const key = await cacheKey(question, []);
    const row = await env.DB.prepare(`SELECT status FROM assistant_cache WHERE question_key = ?`).bind(key).first();
    expect(row).toBeNull();
  });

  it("keeps the decline in history as a decline, not as an error", async () => {
    stubModel({ kind: "religious", answer: "لا أعرف.", cites: [], insufficient: true }, undefined, 2);
    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ما حكم صيام الحامل في رمضان؟" } });
    expect(res.body.status).toBe("declined");
    const history = await api("/assistant/history", { token: user.token });
    expect(history.status).toBe(200);
    expect(history.body.items[0].status).toBe("declined");
    expect(history.body.items[0].decline_reason).toBe("insufficient");
  });
});

describe("the daily allowance", () => {
  it("says the assistant is busy, not that the question was refused", async () => {
    const dayStart = Math.floor(Date.now() / 1000 / 86400) * 86400;
    await env.DB.prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES ('assistant-global', ?, 100000)
       ON CONFLICT(key, window_start) DO UPDATE SET count = excluded.count`,
    )
      .bind(dayStart)
      .run();
    try {
      const user = await newUser("أ");
      const res = await api("/assistant/ask", { token: user.token, body: { question: "سؤال قصير" } });
      expect(res.status).toBe(503);
      expect(res.body.error.message).toBe("المساعد مشغول دلوقتي، جرّب تاني بكرة.");
    } finally {
      await env.DB.prepare(`DELETE FROM rate_limits WHERE key = 'assistant-global'`).run();
    }
  });
});
