import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { fetchMock } from "cloudflare:test";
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
});
