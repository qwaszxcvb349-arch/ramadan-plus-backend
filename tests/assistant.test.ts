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
});
