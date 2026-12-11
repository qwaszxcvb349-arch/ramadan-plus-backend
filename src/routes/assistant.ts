import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { auth, requireAuth } from "../lib/auth";
import { ApiError, errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { enforceRateLimit } from "../lib/ratelimit";

const assistant = new Hono<App>();

const SYSTEM_PROMPT = `أنت مساعد تطبيق «رمضان بلس». قواعدك غير القابلة للتجاوز:
1. أجب بالعربية الفصحى المبسطة، بإيجاز ووضوح.
2. لا تصدر فتوى، ولا تحكم حكمًا شرعيًا على مسألة شخصية. اشرح ما هو معروف عند أهل العلم، وانسب الأقوال لأصحابها بوصف عام، وقل بوضوح إن المسألة تحتاج سؤال عالم متخصص.
3. لا تنسب حديثًا إلى النبي ﷺ إلا إذا كنت متأكدًا من نصه وتخريجه، وإلا قل إنك لا تستطيع تأكيد التخريج ولا تذكره كنص.
4. لا تخترع أرقامًا أو نصوصًا قرآنية. إن لم تكن متأكدًا من الآية فقل ذلك.
5. إن سُئلت عن حالة صحية أو نفسية خطيرة، وجّه إلى طبيب أو مختص، ولا تعطِ تشخيصًا.
6. لا تطلب من المستخدم أي بيانات شخصية، ولا تعطه وعودًا دينية مؤكدة عن قبول العمل.
7. إن كان السؤال خارج نطاق رمضان والعبادة، أجب بإيجاز وقل إن تخصصك رمضان.
8. لا تكتب عبارات ثقة زائفة. عند الشك قل: «الله أعلم، وهذه المسألة تحتاج سؤال عالم».`;

interface AskResult {
  answer: string;
  sources: { title: string; url: string }[];
  confidence: "high" | "limited";
  disclaimer_ar: string;
}

// The app shows these strings as-is, so each state says something true about itself.
const MSG_NOT_CONFIGURED =
  "المساعد الذكي مش متاح دلوقتي\nلسه بيتفعّل، ومش مشكلة في تليفونك. جرّب تاني بعدين.";
const MSG_DAILY_CAP = "المساعد الذكي مش متاح دلوقتي\nوصلنا للحد اليومي. جرّب تاني بكرة.";
const MSG_PROVIDER_DOWN = "المساعد الذكي مش متاح دلوقتي\nفي مشكلة مؤقتة عندنا. جرّب تاني بعدين.";

/**
 * One budget for the whole service, not per user: the model key is shared with another
 * project, so the app has to stop itself before it eats the other project's allowance.
 * The limit is a var so it can be raised without a deploy.
 */
export async function enforceAssistantDailyCap(env: any): Promise<void> {
  const limit = Number(env.ASSISTANT_GLOBAL_DAILY_LIMIT ?? 200);
  if (!Number.isFinite(limit) || limit <= 0) return;
  const dayStart = Math.floor(Date.now() / 1000 / 86400) * 86400;
  const row: { count: number } | null = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES ('assistant-global', ?, 1)
     ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(dayStart)
    .first();
  if ((row?.count ?? 1) > limit) {
    throw new ApiError("assistant_unavailable", 503, MSG_DAILY_CAP);
  }
}

const HISTORY_TURNS = 6;
const HISTORY_CHARS = 1500;
const HISTORY_ANSWER_CHARS = 400;
const CACHE_TTL_DAYS = 30;

interface Turn {
  question: string;
  answer: string;
}

/**
 * The last few exchanges with this user, oldest first, hard-capped so the prompt cannot
 * grow without bound. Answers are trimmed: the point is to let a follow-up make sense,
 * not to replay the whole transcript.
 */
export async function loadHistory(env: any, userId: string): Promise<Turn[]> {
  const rows = await env.DB.prepare(
    `SELECT question, answer FROM assistant_messages WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(userId, HISTORY_TURNS)
    .all();
  const turns: Turn[] = [];
  let used = 0;
  for (const row of rows.results ?? []) {
    const q = String(row.question ?? "").slice(0, 300);
    const a = String(row.answer ?? "").slice(0, HISTORY_ANSWER_CHARS);
    if (used + q.length + a.length > HISTORY_CHARS) break;
    used += q.length + a.length;
    turns.unshift({ question: q, answer: a });
  }
  return turns;
}

/** Arabic diacritics and tatweel carry no meaning for matching, so they are stripped. */
export function normalizeQuestion(question: string): string {
  return question
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, "")
    .replace(/[\u0622\u0623\u0625\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064A")
    .replace(/\u0629/g, "\u0647")
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The cache key covers the question and the context it was asked in, so a cached answer is
 * never replayed into a different conversation. Two people asking the same opening question
 * share one paid call.
 */
export async function cacheKey(question: string, history: Turn[]): Promise<string> {
  const context = history.map((t) => `${t.question}\u0000${t.answer}`).join("\u0001");
  return sha256Hex(`${normalizeQuestion(question)}\u0002${context}`);
}

async function readCache(env: any, key: string): Promise<AskResult | null> {
  const row = await env.DB.prepare(
    `SELECT answer, sources, confidence, created_at FROM assistant_cache WHERE question_key = ?`,
  )
    .bind(key)
    .first();
  if (!row) return null;
  const ageDays = (Date.now() - Date.parse(row.created_at)) / 86400000;
  if (!Number.isFinite(ageDays) || ageDays > CACHE_TTL_DAYS) return null;
  await env.DB.prepare(`UPDATE assistant_cache SET hits = hits + 1 WHERE question_key = ?`).bind(key).run();
  return {
    answer: row.answer,
    sources: JSON.parse(row.sources ?? "[]"),
    confidence: row.confidence === "limited" ? "limited" : "high",
    disclaimer_ar: "هذه إجابة إرشادية وليست فتوى. المسائل الشخصية تحتاج سؤال عالم متخصص.",
  };
}

async function writeCache(env: any, key: string, result: AskResult): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO assistant_cache (question_key, answer, sources, confidence, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(question_key) DO NOTHING`,
  )
    .bind(key, result.answer, JSON.stringify(result.sources), result.confidence, nowIso())
    .run();
}

async function callModel(env: any, question: string, history: Turn[] = []): Promise<AskResult> {
  const baseUrl = env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1";
  if (!env.GROQ_API_KEY) throw new ApiError("assistant_unavailable", 503, MSG_NOT_CONFIGURED);
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: env.ASSISTANT_MODEL ?? "qwen/qwen3.8-27b",
      temperature: 0.3,
      max_tokens: 700,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        ...history.flatMap((t) => [
          { role: "user", content: t.question },
          { role: "assistant", content: t.answer },
        ]),
        { role: "user", content: question },
      ],
    }),
  });
  if (!res.ok) throw new ApiError("assistant_unavailable", 503, MSG_PROVIDER_DOWN);
  const body = (await res.json()) as any;
  const answer = body?.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new ApiError("assistant_unavailable", 503, MSG_PROVIDER_DOWN);
  const limited = /عالم|لا أستطيع|الله أعلم|لست متأكد/.test(answer);
  return {
    answer,
    sources: [],
    confidence: limited ? "limited" : "high",
    disclaimer_ar: "هذه إجابة إرشادية وليست فتوى. المسائل الشخصية تحتاج سؤال عالم متخصص.",
  };
}

assistant.post("/assistant/ask", requireAuth, async (c) => {
  const { user } = auth(c);
  const dailyLimit = Number(c.env.ASSISTANT_DAILY_LIMIT ?? 30);
  await enforceRateLimit(c.env, "assistant-daily", user.id, dailyLimit, 86400);
  await enforceRateLimit(c.env, "assistant-minute", user.id, 6, 60);
  await enforceAssistantDailyCap(c.env);
  const body = await parseJson(
    c,
    z.object({
      question: z.string().min(2).max(1000),
      locale: z.string().max(10).optional(),
      context: z.record(z.any()).optional(),
    }),
  );
  const history = await loadHistory(c.env, user.id);
  const key = await cacheKey(body.question, history);
  const cached = await readCache(c.env, key);
  const result = cached ?? (await callModel(c.env, body.question, history));
  if (!cached) await writeCache(c.env, key, result);
  const requestId = newId();
  await c.env.DB.prepare(
    `INSERT INTO assistant_messages (id, user_id, question, answer, sources, confidence, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(requestId, user.id, body.question, result.answer, JSON.stringify(result.sources), result.confidence, nowIso())
    .run();
  return c.json({ ...result, request_id: requestId, cached: Boolean(cached), context_turns: history.length });
});

assistant.post("/assistant/ask/stream", requireAuth, async (c) => {
  const { user } = auth(c);
  const dailyLimit = Number(c.env.ASSISTANT_DAILY_LIMIT ?? 30);
  await enforceRateLimit(c.env, "assistant-daily", user.id, dailyLimit, 86400);
  await enforceAssistantDailyCap(c.env);
  const body = await parseJson(c, z.object({ question: z.string().min(2).max(1000) }));
  const history = await loadHistory(c.env, user.id);
  const key = await cacheKey(body.question, history);
  const cached = await readCache(c.env, key);
  const result = cached ?? (await callModel(c.env, body.question, history));
  if (!cached) await writeCache(c.env, key, result);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const words = result.answer.split(/(\s+)/);
      for (const word of words) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: word })}\n\n`));
      }
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ done: true, sources: result.sources, confidence: result.confidence, disclaimer_ar: result.disclaimer_ar })}\n\n`,
        ),
      );
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
});

assistant.get("/assistant/history", requireAuth, async (c) => {
  const { user } = auth(c);
  const rows = await c.env.DB.prepare(
    `SELECT id, question, answer, sources, confidence, created_at FROM assistant_messages
      WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
  )
    .bind(user.id)
    .all<any>();
  return c.json({
    items: rows.results.map((r: any) => ({ ...r, sources: JSON.parse(r.sources ?? "[]") })),
    next_cursor: null,
  });
});

export default assistant;
