import { Hono } from "hono";
import { z } from "zod";
import type { App } from "../types";
import { auth, requireAuth } from "../lib/auth";
import { ApiError, errors, nowIso, parseJson } from "../lib/http";
import { newId } from "../lib/ids";
import { enforceRateLimit } from "../lib/ratelimit";
import {
  type Credit,
  type GroundingSource,
  normalizeArabic,
  searchGrounding,
  verifyGroundedAnswer,
} from "../lib/grounding";

const assistant = new Hono<App>();

const SYSTEM_PROMPT = `أنت مساعد تطبيق «رمضان بلس». قواعدك غير القابلة للتجاوز:
1. أجب بالعربية الفصحى المبسطة، بإيجاز ووضوح.
2. مع السؤال قائمة مصادر مرقّمة. لا تستشهد إلا بمعرّفات موجودة في القائمة، ولا تخترع معرّفًا ولا رقمًا.
3. لا تكتب نص آية ولا نص حديث من عندك. إن اقتبست شيئًا فانقله حرفيًا من نص المصدر المعطى، بين «...».
4. إن لم تجد في القائمة ما يجيب السؤال، اجعل insufficient=true، ولا تستشهد بشيء، وقل بصراحة إنك لم تجد مصدرًا موثوقًا.
5. لا تصدر فتوى، ولا تحكم حكمًا شرعيًا على مسألة شخصية. اشرح ما هو معروف عند أهل العلم، وانسب الأقوال لأصحابها بوصف عام، وقل بوضوح إن المسألة تحتاج سؤال عالم متخصص.
6. إن سُئلت عن حالة صحية أو نفسية خطيرة، وجّه إلى طبيب أو مختص، ولا تعطِ تشخيصًا.
7. لا تطلب من المستخدم أي بيانات شخصية، ولا تعطه وعودًا دينية مؤكدة عن قبول العمل.
8. لا تكتب عبارات ثقة زائفة. عند الشك قل: «الله أعلم، وهذه المسألة تحتاج سؤال عالم».
9. أخرج JSON فقط، بلا أي نص قبله أو بعده، بهذا الشكل بالضبط:
{"answer": "الإجابة بالعربية", "cites": ["q:2:183"], "insufficient": false}`;

// The app shows these strings as-is, so each state says something true about itself.
const MSG_NOT_CONFIGURED =
  "المساعد الذكي مش متاح دلوقتي\nلسه بيتفعّل، ومش مشكلة في تليفونك. جرّب تاني بعدين.";
const MSG_DAILY_CAP = "المساعد الذكي مش متاح دلوقتي\nوصلنا للحد اليومي. جرّب تاني بكرة.";
const MSG_PROVIDER_DOWN = "المساعد الذكي مش متاح دلوقتي\nفي مشكلة مؤقتة عندنا. جرّب تاني بعدين.";

/**
 * A decline is not an error: it is the correct answer when we have no source. It comes back as
 * 200 with status "declined", so the app can tell "we do not know" apart from "something broke".
 */
// Two sentences, because "rephrase it" is only useful advice when the question was the problem.
// When the corpus simply has nothing on the subject, telling someone to rephrase sends them round
// a loop; both are still a 200 with status "declined".
const DECLINE_NO_SOURCE = "مالقيتش عندي مصدر للسؤال ده. جرّب تسأل عن موضوع تاني، أو اسأل عالم.";
const DECLINE_REPHRASE = "مش قادر أجاوب على السؤال ده من مصدر موثوق. جرّب تسأل صيغة تانية، أو اسأل عالم.";
const DISCLAIMER = "هذه إجابة إرشادية وليست فتوى. المسائل الشخصية تحتاج سؤال عالم متخصص.";

export interface AnswerPayload {
  status: "grounded" | "declined";
  answer: string;
  sources: GroundingSource[];
  credits: Credit[];
  confidence: "high" | "limited";
  decline_reason: "no_source" | "insufficient" | "unverified" | null;
  disclaimer_ar: string;
}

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

/** Kept for the cache key and for callers that imported it: one normaliser, in grounding. */
export function normalizeQuestion(question: string): string {
  return normalizeArabic(question);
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
/**
 * Bumped whenever the guard, the prompt or the source list a cached answer was built from changes.
 * A cached answer must not outlive the rules that produced it: after a change to how scripture is
 * verified or replaced, an old row is a wrong answer served as a fast one.
 */
const CACHE_VERSION = "2";

export async function cacheKey(question: string, history: Turn[]): Promise<string> {
  const context = history.map((t) => `${t.question}\u0000${t.answer}`).join("\u0001");
  return sha256Hex(`${normalizeQuestion(question)}\u0002${context}\u0003${CACHE_VERSION}`);
}

function creditsOf(sources: GroundingSource[]): Credit[] {
  const seen = new Map<string, Credit>();
  for (const source of sources) seen.set(`${source.credit.label}|${source.credit.url}`, source.credit);
  return [...seen.values()];
}

function decline(reason: "no_source" | "insufficient" | "unverified"): AnswerPayload {
  return {
    status: "declined",
    answer: reason === "no_source" ? DECLINE_NO_SOURCE : DECLINE_REPHRASE,
    sources: [],
    credits: [],
    confidence: "limited",
    decline_reason: reason,
    disclaimer_ar: DISCLAIMER,
  };
}

async function readCache(env: any, key: string): Promise<AnswerPayload | null> {
  const row = await env.DB.prepare(
    `SELECT answer, sources, confidence, status, decline_reason, created_at FROM assistant_cache WHERE question_key = ?`,
  )
    .bind(key)
    .first();
  if (!row) return null;
  const ageDays = (Date.now() - Date.parse(row.created_at)) / 86400000;
  if (!Number.isFinite(ageDays) || ageDays > CACHE_TTL_DAYS) return null;
  const sources: GroundingSource[] = JSON.parse(row.sources ?? "[]");
  // "Grounded" means the server copied a source into the answer. A row that claims otherwise is a
  // leftover from before grounding existed: treat it as a miss and answer it properly instead of
  // replaying an answer with no reference.
  if (row.status === "grounded" && !sources.length) return null;
  await env.DB.prepare(`UPDATE assistant_cache SET hits = hits + 1 WHERE question_key = ?`).bind(key).run();
  return {
    status: row.status === "grounded" ? "grounded" : "declined",
    answer: row.answer,
    sources,
    credits: creditsOf(sources),
    confidence: row.confidence === "limited" ? "limited" : "high",
    decline_reason: (row.decline_reason as AnswerPayload["decline_reason"]) ?? null,
    disclaimer_ar: DISCLAIMER,
  };
}

async function writeCache(env: any, key: string, result: AnswerPayload): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO assistant_cache (question_key, answer, sources, confidence, status, decline_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(question_key) DO NOTHING`,
  )
    .bind(
      key,
      result.answer,
      JSON.stringify(result.sources),
      result.confidence,
      result.status,
      result.decline_reason,
      nowIso(),
    )
    .run();
}

/** The model gets the question, the recent conversation, and the retrieved sources. Nothing else. */
function candidateBlock(sources: GroundingSource[]): string {
  return sources
    .map((source) => {
      const grade = source.type === "hadith" ? `، ${source.grade}` : "";
      return `- ${source.id} (${source.reference_ar}${grade}): ${source.text}`;
    })
    .join("\n");
}

async function callModel(
  env: any,
  question: string,
  history: Turn[],
  candidates: GroundingSource[],
): Promise<unknown> {
  const baseUrl = env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1";
  if (!env.GROQ_API_KEY) throw new ApiError("assistant_unavailable", 503, MSG_NOT_CONFIGURED);
  const userContent = `السؤال: ${question}\n\nالمصادر المتاحة:\n${candidateBlock(candidates)}`;
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: env.ASSISTANT_MODEL ?? "qwen/qwen3.8-27b",
      temperature: 0.2,
      max_tokens: 700,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        ...history.flatMap((t) => [
          { role: "user", content: t.question },
          { role: "assistant", content: t.answer },
        ]),
        { role: "user", content: userContent },
      ],
    }),
  });
  if (!res.ok) throw new ApiError("assistant_unavailable", 503, MSG_PROVIDER_DOWN);
  const body = (await res.json()) as any;
  const content = body?.choices?.[0]?.message?.content;
  if (!content) throw new ApiError("assistant_unavailable", 503, MSG_PROVIDER_DOWN);
  return parseModelJson(String(content));
}

/** Models wrap JSON in prose or fences often enough that this has to be forgiving about that. */
export function parseModelJson(raw: string): unknown {
  const cleaned = raw.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Retrieval, then the model, then the guard. The order matters: when the corpus has nothing to
 * offer, the model is never called, so a question we cannot answer costs nothing and cannot
 * come back as prose from memory.
 */
export async function answerQuestion(env: any, question: string, history: Turn[]): Promise<AnswerPayload> {
  const found = await searchGrounding(env, question);
  const candidates: GroundingSource[] = [...found.quran, ...found.hadith];
  const shown = candidates.map((source) => source.id);
  // The log line that makes a decline diagnosable from the outside: what retrieval offered, and
  // what the model did with it. Without it, "the corpus does not cover this" and "our search
  // cannot find it" look identical.
  const log = (status: string, reason: string | null) =>
    console.log(
      JSON.stringify({ event: "assistant_retrieval", question: question.slice(0, 200), shown, status, decline_reason: reason }),
    );
  if (!candidates.length) {
    log("declined", "no_source");
    return decline("no_source");
  }

  const raw = await callModel(env, question, history, candidates);
  const outcome = await verifyGroundedAnswer(env, raw, { candidates: candidates.map((c) => c.id) });
  if (!outcome.ok) {
    console.warn(
      JSON.stringify({ event: "assistant_answer_refused", reason: outcome.reason, detail: outcome.detail ?? null }),
    );
    log("declined", "unverified");
    return decline("unverified");
  }
  // The model had candidates and said none of them answer the question. That is a decline, but a
  // different one from "retrieval found nothing", and the difference is worth keeping in the log.
  if (!outcome.sources.length) {
    log("declined", "insufficient");
    return decline("insufficient");
  }

  const limited = /عالم|لا أستطيع|الله أعلم|لست متأكد/.test(outcome.answer);
  log("grounded", null);
  return {
    status: "grounded",
    answer: outcome.answer,
    sources: outcome.sources,
    credits: creditsOf(outcome.sources),
    confidence: limited ? "limited" : "high",
    decline_reason: null,
    disclaimer_ar: DISCLAIMER,
  };
}

async function record(env: any, userId: string, question: string, result: AnswerPayload): Promise<string> {
  const requestId = newId();
  await env.DB.prepare(
    `INSERT INTO assistant_messages (id, user_id, question, answer, sources, confidence, status, decline_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      requestId,
      userId,
      question,
      result.answer,
      JSON.stringify(result.sources),
      result.confidence,
      result.status,
      result.decline_reason,
      nowIso(),
    )
    .run();
  return requestId;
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
  const result = cached ?? (await answerQuestion(c.env, body.question, history));
  if (!cached) await writeCache(c.env, key, result);
  const requestId = await record(c.env, user.id, body.question, result);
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
  const result = cached ?? (await answerQuestion(c.env, body.question, history));
  if (!cached) await writeCache(c.env, key, result);
  const requestId = await record(c.env, user.id, body.question, result);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const word of result.answer.split(/(\s+)/)) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: word })}\n\n`));
      }
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            done: true,
            status: result.status,
            sources: result.sources,
            credits: result.credits,
            confidence: result.confidence,
            decline_reason: result.decline_reason,
            disclaimer_ar: result.disclaimer_ar,
            request_id: requestId,
            cached: Boolean(cached),
          })}\n\n`,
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
    `SELECT id, question, answer, sources, confidence, status, decline_reason, created_at
       FROM assistant_messages WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
  )
    .bind(user.id)
    .all<any>();
  return c.json({
    items: rows.results.map((r: any) => {
      const sources = JSON.parse(r.sources ?? "[]");
      // Same invariant as the cache: an answer with no source is not a grounded answer, even if
      // it was stored before grounding existed.
      const grounded = r.status === "grounded" && sources.length > 0;
      return {
        ...r,
        sources,
        status: grounded ? "grounded" : "declined",
        decline_reason: grounded ? null : (r.decline_reason ?? "legacy_ungrounded"),
      };
    }),
    next_cursor: null,
  });
});

export default assistant;
