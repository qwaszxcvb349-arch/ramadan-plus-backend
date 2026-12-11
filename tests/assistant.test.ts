import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env, fetchMock } from "cloudflare:test";
import { api, newUser } from "./helpers";

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

describe("assistant", () => {
  it("proxies the model call and never exposes the key to the client", async () => {
    fetchMock
      .get("https://api.groq.com")
      .intercept({ path: "/openai/v1/chat/completions", method: "POST" })
      .reply(200, {
        choices: [{ message: { content: "الصيام ركن من أركان الإسلام، وتفاصيل الحالات الشخصية تحتاج سؤال عالم." } }],
      });

    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "ما هو الصيام؟" } });
    expect(res.status).toBe(200);
    expect(res.body.answer).toContain("الصيام");
    expect(res.body.disclaimer_ar).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toContain("test-groq-key");
  });

  it("returns 503, not a fake answer, when the provider fails", async () => {
    fetchMock
      .get("https://api.groq.com")
      .intercept({ path: "/openai/v1/chat/completions", method: "POST" })
      .reply(500, { error: "upstream down" });

    const user = await newUser("أ");
    const res = await api("/assistant/ask", { token: user.token, body: { question: "سؤال" } });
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
      expect(res.body.error.message).toContain("وصلنا للحد اليومي");
    } finally {
      await env.DB.prepare(`DELETE FROM rate_limits WHERE key = 'assistant-global'`).run();
    }
  });

  it("sends the earlier exchange back to the model so a follow-up makes sense", async () => {
    fetchMock
      .get("https://api.groq.com")
      .intercept({ path: "/openai/v1/chat/completions", method: "POST" })
      .reply(200, { choices: [{ message: { content: "الأول: الصيام ركن، ويحتاج نية من الليل." } }] });
    const user = await newUser("أ");
    const first = await api("/assistant/ask", { token: user.token, body: { question: "ما أول ما يجب تعلمه عن الصيام؟" } });
    expect(first.status).toBe(200);
    expect(first.body.context_turns).toBe(0);

    let seen = "";
    fetchMock
      .get("https://api.groq.com")
      .intercept({
        path: "/openai/v1/chat/completions",
        method: "POST",
        body: (b: string) => {
          seen = String(b);
          return true;
        },
      })
      .reply(200, { choices: [{ message: { content: "الثاني: والثاني هو ما ذكرناه." } }] });
    const second = await api("/assistant/ask", { token: user.token, body: { question: "وما الثاني؟" } });
    expect(second.status).toBe(200);
    expect(second.body.context_turns).toBe(1);
    // The previous question and answer must be in the prompt, or the follow-up is meaningless.
    expect(seen).toContain("ما أول ما يجب تعلمه عن الصيام؟");
    expect(seen).toContain("الصيام ركن");
    expect(seen).toContain("وما الثاني؟");
  });

  it("does not pay twice for the same question in the same context", async () => {
    fetchMock
      .get("https://api.groq.com")
      .intercept({ path: "/openai/v1/chat/completions", method: "POST" })
      .reply(200, { choices: [{ message: { content: "الصيام في السفر له أحكام، والمسألة تحتاج سؤال عالم." } }] });
    const a = await newUser("أ");
    const b = await newUser("ب");
    const question = "ما حكم الصيام في السفر؟";
    const one = await api("/assistant/ask", { token: a.token, body: { question } });
    expect(one.status).toBe(200);
    expect(one.body.cached).toBe(false);
    // Same question, same (empty) context, different person: served from storage, no model call.
    const two = await api("/assistant/ask", { token: b.token, body: { question } });
    expect(two.status).toBe(200);
    expect(two.body.cached).toBe(true);
    expect(two.body.answer).toBe(one.body.answer);
  });
});
