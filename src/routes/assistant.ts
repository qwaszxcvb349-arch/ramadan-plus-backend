import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../env";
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
4. القائمة فيها مصادر تخص موضوع السؤال. إن وجدت مصدرًا يخص السؤال — ولو لم يجب عنه كل التفاصيل — فاذكر ما فيه، واستشهد بمعرّفه، ولا ترفض. اجعل insufficient=true فقط إذا كانت المصادر كلها لا تخص السؤال إطلاقًا. ولا تكتب نص آية أو حديث أو حكمًا من عندك أبدًا.
5. لا تصدر فتوى، ولا تحكم حكمًا شرعيًا بصوتك أنت. إذا كانت المصادر تحوي نصوصًا فقهية (معرّفاتها تبدأ بـ f:) فاعرض الأقوال التي يذكرها النص نفسه: لكل قول صاحبه كما سمّاه (مالك، الشافعي، أبو حنيفة، أحمد، الجمهور، الظاهرية…)، وبيّن من وافق ومن خالف وأين يفترقون، وانقل من المصدر عبارة قصيرة بين «...». اذكر الكتاب والمؤلف. ولا تنسب إلى مذهب قولًا لم يذكره النص، ولا تجمع الأقوال في حكم واحد من عندك. وإن لم يذكر النص إلا قولًا واحدًا فقل ذلك: «ذكر المصدر قول كذا، ولم يذكر غيره». واختم بأن المسألة تحتاج سؤال عالم متخصص.
6. إن سُئلت عن حالة صحية أو نفسية خطيرة، وجّه إلى طبيب أو مختص، ولا تعطِ تشخيصًا.
7. لا تطلب من المستخدم أي بيانات شخصية، ولا تعطه وعودًا دينية مؤكدة عن قبول العمل.
8. لا تكتب عبارات ثقة زائفة. عند الشك قل: «الله أعلم، وهذه المسألة تحتاج سؤال عالم».
9. النص الفقهي ليس وحيًا ولا هو قولك: هو نقل عن كتاب. لا تحذف اسم صاحبه من الجملة التي تنقلها، ولا تحوّل «قال مالك» إلى «يُشرع».
10. صنّف السؤال قبل أي شيء، وضع التصنيف في kind:
   - "religious": كل ما يتصل بالشرع — عقيدة، فقه، عبادة، قرآن، حديث، رمضان، حلال وحرام، أخلاق، فتوى.
   - "general": كل ما لا يتصل بالشرع — جغرافيا، تاريخ، علوم، رياضيات، لغة، معلومات عامة، أو أي سؤال دنيوي.
11. إن كان kind="religious" فالتزم القواعد من ٢ إلى ٩، ولا تجب إلا من المصادر، وcites لا تكون فارغة.
12. إن كان kind="general" فأجب من معرفتك العامة بصدق وإيجاز، واجعل cites=[]، ولا تذكر أي مصدر شرعي ولا تدّعِ مصدرًا ولا تقل «ذكر المصدر»، واجعل insufficient=false. إن كنت لا تعرف الإجابة فقل ذلك صريحًا في answer، واجعل kind="general" وinsufficient=false.
13. لا تخلط بين الحالتين: جواب general لا يُنسب إلى مصدر، وجواب religious لا يخرج بلا cites.
14. أخرج JSON فقط، بلا أي نص قبله أو بعده، بهذا الشكل بالضبط:
{"kind": "religious", "answer": "الإجابة بالعربية", "cites": ["q:2:183"], "insufficient": false}`;

// The app shows these strings as-is, so each state says something true about itself.
const MSG_NOT_CONFIGURED =
  "المساعد الذكي مش متاح دلوقتي\nلسه بيتفعّل، ومش مشكلة في تليفونك. جرّب تاني بعدين.";
// The whole service is out of allowance for the day. Say what is true and what to do, without
// making the person think their question was refused.
const MSG_DAILY_CAP = "المساعد مشغول دلوقتي، جرّب تاني بكرة.";
const MSG_PROVIDER_DOWN = "المساعد الذكي مش متاح دلوقتي\nفي مشكلة مؤقتة عندنا. جرّب تاني بعدين.";
const MSG_BUSY = "المساعد مشغول شوية دلوقتي.\nاستنى عشرين ثانية وجرّب تاني.";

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
/**
 * Shown with a general answer. It says the two things a person needs to judge it: this is not a
 * religious ruling, and there is no religious source behind it. An answer without this note would
 * look exactly like a grounded one.
 */
const GENERAL_NOTE = "السؤال ده مش سؤال شرعي، فالإجابة دي من معرفة عامة ومش من مصدر شرعي.";

export interface AnswerPayload {
  /**
   * "grounded" - answered from a source we can point at.
   * "general"  - the question was not a religious one, answered from the model's own knowledge and
   *              explicitly marked as having no religious source.
   * "declined" - we would not answer.
   */
  status: "grounded" | "general" | "declined";
  answer: string;
  sources: GroundingSource[];
  credits: Credit[];
  confidence: "high" | "limited";
  /** True only when every claim in `answer` is tied to a source the app can open. */
  sourced: boolean;
  decline_reason: "no_source" | "insufficient" | "unverified" | "not_religious" | null;
  /**
   * How many sources retrieval offered. A decline with `retrieval_found: 0` means the corpus has
   * nothing on the subject; a decline with a positive number means it does, and the answer still
   * could not be built from it. Those are different problems and the app can show them differently.
   */
  retrieval_found: number;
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
  const count = row?.count ?? 1;
  // Nothing to the person, but the log should say the allowance is running out before it runs out:
  // the only way to see a growing service is a line that appears before the first refusal does.
  for (const mark of [Math.floor(limit * 0.7), Math.floor(limit * 0.9)]) {
    if (mark > 0 && count === mark) {
      console.log(JSON.stringify({ event: "assistant_cap_warning", used: count, limit, percent: Math.round((count / limit) * 100) }));
    }
  }
  if (count > limit) {
    throw new ApiError("assistant_unavailable", 503, MSG_DAILY_CAP);
  }
}

/** Long enough for a 700-token answer, short enough that a hang is not a hung screen. */
// One attempt may not outlive this, and the whole call may not outlive MODEL_BUDGET_MS. The screen
// gives up at fifteen seconds; a reply that arrives after that is a reply nobody reads.
const MODEL_TIMEOUT_MS = 6000;
const MODEL_BUDGET_MS = 10000;

const HISTORY_TURNS = 4;
const HISTORY_CHARS = 900;
const HISTORY_ANSWER_CHARS = 240;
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

function decline(
  reason: "no_source" | "insufficient" | "unverified" | "not_religious",
  retrievalFound = 0,
): AnswerPayload {
  return {
    status: "declined",
    answer: reason === "no_source" ? DECLINE_NO_SOURCE : DECLINE_REPHRASE,
    // Nothing is cited by a decline, which is the point: the app must not show a source next to a
    // refusal. What retrieval found is reported separately, in `retrieval_found`.
    sources: [],
    credits: [],
    confidence: "limited",
    sourced: false,
    decline_reason: reason,
    retrieval_found: retrievalFound,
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
  // Only a grounded answer that carries a source may be replayed. A row that claims grounding with
  // no source is a leftover from before grounding existed, and a stored *decline* is worse than
  // useless: it says "the corpus has nothing for this question", but the corpus changes - a surah
  // table, a fiqh book, a corrected verse - and replaying the old refusal hides the new material
  // for the whole cache lifetime. Declines are cheap to recompute (no model call, one index
  // lookup), so they are always re-asked.
  if (row.status !== "grounded" || !sources.length) return null;
  await env.DB.prepare(`UPDATE assistant_cache SET hits = hits + 1 WHERE question_key = ?`).bind(key).run();
  return {
    status: row.status === "grounded" ? "grounded" : "declined",
    answer: row.answer,
    sources,
    credits: creditsOf(sources),
    confidence: row.confidence === "limited" ? "limited" : "high",
    sourced: true,
    decline_reason: (row.decline_reason as AnswerPayload["decline_reason"]) ?? null,
    retrieval_found: sources.length,
    disclaimer_ar: DISCLAIMER,
  };
}

async function writeCache(env: any, key: string, result: AnswerPayload): Promise<void> {
  // A decline is never stored: see readCache. Only an answer the server could point at a source for
  // is worth keeping.
  if (result.status !== "grounded" || !result.sources.length) return;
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
/**
 * How many sources the model is shown, and how much of each.
 *
 * The provider's per-minute input token allowance is small (it answered 429 with "input tokens per
 * minute (ITPM)" and a limit in the thousands), and a prompt with twenty-four full hadith texts plus
 * six turns of history is what tripped it. Eight sources with their text cut to a generous length is
 * enough for the model to pick one and cite it, and it keeps a burst of questions inside the limit.
 */
const PROMPT_SOURCES = 10;
// What the model actually reads. Thirty-three passages of five hundred characters is a prompt the
// provider charges for and the model loses the question inside; the eight closest, each still long
// enough to quote from, answer better and cost a quarter of the tokens.
const PROMPT_SOURCE_CHARS = 320;
const MAX_PROMPT_SOURCES = 7;

function candidateBlock(sources: GroundingSource[]): string {
  return sources
    .slice(0, PROMPT_SOURCES)
    .map((source) => {
      const grade = source.type === "hadith" ? `، ${source.grade}` : "";
      const text = source.text.length > PROMPT_SOURCE_CHARS ? `${source.text.slice(0, PROMPT_SOURCE_CHARS)}…` : source.text;
      return `- ${source.id} (${source.reference_ar}${grade}): ${text}`;
    })
    .join("\n");
}

async function callModel(
  env: any,
  question: string,
  history: Turn[],
  candidates: GroundingSource[],
  repair = false,
  mode: "religious" | "general" = "religious",
): Promise<unknown> {
  const baseUrl = env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1";
  if (!env.GROQ_API_KEY) throw new ApiError("assistant_unavailable", 503, MSG_NOT_CONFIGURED);
  const asked = repair
    ? `السؤال: ${question}\n\nالمصادر المتاحة:\n${candidateBlock(candidates)}\n\n` +
      "محاولة تانية: في المصادر دي مصدر يخص السؤال. اختر أقرب مصدرين واذكر ما فيهما، واستشهد بمعرّفهما في cites. " +
      "لا تجعل insufficient=true إلا إذا كانت المصادر لا تخص السؤال إطلاقًا."
    : `السؤال: ${question}\n\nالمصادر المتاحة:\n${candidateBlock(candidates)}`;
  // A general question is asked with no sources at all: handing the model a list of verses and then
  // telling it not to use them is an invitation to cite one.
  const userContent =
    mode === "general" && !candidates.length
      ? `السؤال: ${question}\n\n(لا توجد مصادر شرعية لهذا السؤال، لأنه سؤال عام. أجب من معرفتك العامة واجعل cites فارغة.)`
      : asked;
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...history.flatMap((t) => [
      { role: "user", content: t.question },
      { role: "assistant", content: t.answer },
    ]),
    { role: "user", content: userContent },
  ];

  const deadline = Date.now() + MODEL_BUDGET_MS;
  const attempt = async (model: string, timeoutMs: number): Promise<Response> => {
    // A request that never returns is a 503 the user reads as "the assistant is broken". The budget
    // is the whole call, so the second try gets what is left of it rather than a fresh timeout.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.GROQ_API_KEY}`,
        },
        // Four hundred is an answer and a list of citations; seven hundred was paying for prose the
        // schema does not allow anyway, and it is what pushed a single user past the token budget.
        body: JSON.stringify({ model, temperature: 0.2, max_tokens: 400, messages }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  // Two tries, and the second is only for the failures worth retrying: a rate limit, a provider
  // error, or a timeout. A bad request is not retried - it would fail the same way.
  // No second model unless one is configured: a fallback that the provider does not serve for this
  // account turns every failure into a second guaranteed failure, which is what happened when
  // llama-3.3-70b-versatile answered model_not_found for this key.
  const models = [env.ASSISTANT_MODEL ?? "qwen/qwen3.8-27b"];
  // Only a model named in the environment. A guessed fallback is a call that comes back
  // model_not_found, which is a failure wearing the costume of a retry - this key answered exactly
  // that for llama-3.1-8b-instant.
  if (env.ASSISTANT_MODEL_FALLBACK && !models.includes(env.ASSISTANT_MODEL_FALLBACK)) {
    models.push(env.ASSISTANT_MODEL_FALLBACK);
  }
  let lastFailure = "";
  for (const model of models) {
    for (let tries = 0; tries < 2; tries += 1) {
      const remaining = deadline - Date.now();
      if (remaining < 800) {
        lastFailure = lastFailure || "budget_exhausted";
        break;
      }
      let res: Response;
      try {
        res = await attempt(model, Math.min(MODEL_TIMEOUT_MS, remaining));
      } catch (error) {
        lastFailure = `timeout_or_network:${String((error as Error)?.name ?? error)}`;
        console.warn(JSON.stringify({ event: "assistant_provider_failed", model, failure: lastFailure }));
        continue;
      }
      if (res.ok) {
        // Reading the body can fail on its own: an abort that lands after the headers arrives as a
        // rejected `json()`, and an unhandled one of those is a 500 with no message at all - which is
        // exactly what a person sees as "it hung". Caught here, it is one more retryable failure.
        let body: any = null;
        try {
          body = await res.json();
        } catch (error) {
          lastFailure = `body_unreadable:${String((error as Error)?.name ?? error)}`;
          console.warn(JSON.stringify({ event: "assistant_provider_failed", model, failure: lastFailure }));
          continue;
        }
        const content = body?.choices?.[0]?.message?.content;
        if (!content) {
          lastFailure = "empty_choices";
          console.warn(JSON.stringify({ event: "assistant_provider_failed", model, failure: lastFailure }));
          continue;
        }
        return parseModelJson(String(content));
      }
      // The provider's own words, kept for the log. This is the difference between "the provider is
      // down" as a theory and the status and error code that actually came back.
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      lastFailure = `http_${res.status}:${detail.replace(/\s+/g, " ")}`;
      console.warn(JSON.stringify({ event: "assistant_provider_failed", model, failure: lastFailure }));
      const retryable = res.status === 429 || res.status >= 500;
      const modelRejected = res.status === 400 || res.status === 404;
      if (modelRejected) break; // try the next model instead of the same bad request again
      // A per-minute token limit is spent for the whole minute: waiting and asking the same model
      // again only burns the budget the second model could have used. Switch now.
      if (res.status === 429) break;
      if (!retryable) break;
      // A rate limit is a wait, not a failure. The provider tells us how long in its own header or
      // in the message; either way the wait is capped so a request cannot hang the screen.
      const retryAfter = Number(res.headers.get("retry-after") ?? "0");
      const waitMs = Math.min(8000, retryAfter > 0 ? retryAfter * 1000 : 1500 * (tries + 1));
      // Never wait past the budget: a retry that starts after the screen gave up is worse than a
      // clear "try again" now.
      if (waitMs > 0 && Date.now() + waitMs < deadline) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  // The provider's minute is spent. Workers AI is the same Cloudflare account, needs no key of its
  // own and no card, and has its own free daily allowance - so a busy minute is answered by a
  // smaller model instead of by an error.
  if (env.AI) {
    for (const model of workersAiModels(env)) {
      try {
        const fallback = await env.AI.run(model as never, {
          messages,
          max_tokens: 400,
          temperature: 0.2,
        } as never);
        // The binding answers in two shapes depending on the model: a ready-made object in
        // `response`, or chat-completions text in `choices[0].message.content`. Reading only the
        // string shape is what turned a good answer into "[object Object]" and then into "busy".
        const reply = (fallback as any)?.response ?? (fallback as any)?.choices?.[0]?.message?.content;
        const parsed = aiReplyToAnswer(reply);
        if (parsed) {
          console.log(JSON.stringify({ event: "assistant_ai_fallback", model, reason: lastFailure.slice(0, 120) }));
          return parsed;
        }
        lastFailure = `ai_no_json:${model}`;
        continue;
      } catch (error) {
        // A retired model id answers 5028 and nothing else. The list below is ordered so a model
        // that disappears costs one failed call, not the fallback.
        lastFailure = `ai_failed:${model}:${String((error as Error)?.message ?? error).slice(0, 160)}`;
        console.warn(JSON.stringify({ event: "assistant_ai_fallback_failed", model, failure: lastFailure.slice(0, 260) }));
      }
    }
  }
  // The minute's tokens are gone. That is a "come back in a moment", not "the assistant is broken":
  // the app can show a countdown instead of a dead end.
  if (/http_429/.test(lastFailure)) {
    throw new ApiError("assistant_busy", 429, MSG_BUSY, { retry_after_seconds: 20, last_failure: lastFailure });
  }
  throw new ApiError("assistant_unavailable", 503, MSG_PROVIDER_DOWN, { last_failure: lastFailure });
}


/**
 * The Workers AI models the fallback may use, best first. These ids rot: one was retired on
 * 2026-05-30 and the fallback kept answering "busy" for weeks because the id was hardcoded. The
 * first entry is the one measured against the corpus; the rest are there so a retirement costs one
 * failed call instead of the whole fallback.
 */
export function workersAiModels(env: Env): string[] {
  const configured = (env.ASSISTANT_AI_MODEL ?? "").trim();
  const defaults = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-4-scout-17b-16e-instruct"];
  return [...new Set([configured, ...defaults].filter((m) => m.length > 0))];
}


/**
 * Workers AI answers in two shapes: an object already parsed into `response`, or chat-completions
 * text in `choices[0].message.content`. Both have to be read, or a correct answer arrives as the
 * string "[object Object]" and the fallback reports itself broken while it is working.
 */
export function aiReplyToAnswer(reply: unknown): unknown | null {
  const parsed = typeof reply === "object" && reply !== null ? reply : reply ? parseModelJson(String(reply)) : null;
  return parsed && (parsed as any).answer ? parsed : null;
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
 * Terms that make a question religious whatever the model thinks. The model decides in every other
 * case; this list only ever moves a question *towards* the sourced path, never away from it, so a
 * misjudgement here can cost a decline but can never produce a religious answer with no source.
 */
const RELIGIOUS_MARKERS = [
  // Words that are religious on their own. The bar is deliberate: a word that also carries an
  // everyday meaning ("سنة" = year, "عالم" = world, "الجمهور" = the audience) stays out, because a
  // false positive here turns a general question into a refusal.
  "الله", "ربنا", "الشرع", "شرعي", "حكم شرعي", "أحكام", "فتوى", "مذهب", "مذاهب",
  "حلال", "حرام", "مكروه", "مندوب", "بدعة", "ذنب", "توبة", "استغفار",
  "صلاة", "صلاه", "الصلاة", "صلوات", "فجر", "ظهر", "عصر", "مغرب", "عشاء", "تراويح", "قيام الليل",
  "صيام", "صوم", "الصيام", "الصوم", "إفطار", "افطار", "سحور", "السحور", "كفارة", "فدية",
  "رمضان", "ليلة القدر", "عيد الفطر", "عيد الأضحى", "زكاة", "الزكاة", "صدقة",
  "حج", "عمرة", "الطواف", "الوضوء", "وضوء", "تيمم", "جنابة", "حيض", "نفاس",
  "قرآن", "القرآن", "قران", "سورة", "سوره", "الآية", "آيات", "آية كريمة", "تفسير",
  "حديث", "الحديث", "النبي", "الرسول", "ﷺ", "صحابة", "إجماع", "اجماع", "قياس شرعي",
  "عقيدة", "توحيد", "إيمان", "دعاء", "أذكار", "اذكار", "تسبيح", "استخارة", "شفاعة", "برزخ",
  "مفتي", "دار الإفتاء", "الأزهر", "ازهر", "جمهور الفقهاء", "السنة النبوية",
];



/**
 * The prompt's shortlist, with one rule on top of the ranking: if any verse was retrieved, a verse
 * is shown. Fiqh passages are longer and match more of a question's words, so they fill the top of
 * the list and the verse that actually settles the question - «وكلوا واشربوا حتى يتبين لكم الخيط
 * الأبيض من الخيط الأسود من الفجر» for a question about suhoor - never reaches the model. One
 * reserved slot costs one fiqh passage and buys the evidence underneath it.
 */
export function shortlistOf(candidates: GroundingSource[], limit = MAX_PROMPT_SOURCES): GroundingSource[] {
  const picked = candidates.slice(0, limit);
  if (picked.some((source) => source.type === "quran")) return picked;
  const verse = candidates.find((source) => source.type === "quran");
  // First, not last: the model reads the list in order, and a verse placed after six fiqh passages
  // is a verse it does not use. This is the slot the evidence gets.
  if (verse) return [verse, ...picked.slice(0, Math.max(0, limit - 1))];
  return picked;
}

/**
 * Which way a question goes, decided before the model is called. Three outcomes and no fourth:
 * a religious question with nothing to cite is refused, a question with no candidate material is
 * asked as a general question, and everything else goes down the sourced path where the model's own
 * `kind` gets the final say.
 */
export function decidePath(
  candidateCount: number,
  forcedReligious: boolean,
): "decline_no_source" | "ask_general" | "ask_religious" {
  if (candidateCount === 0) return forcedReligious ? "decline_no_source" : "ask_general";
  return "ask_religious";
}

/** True when the wording leaves no doubt the question is religious. */
export function looksReligious(question: string): boolean {
  const normalized = normalizeArabic(question);
  return RELIGIOUS_MARKERS.some((marker) => normalized.includes(normalizeArabic(marker)));
}


/**
 * A general answer that names scripture or a hadith collection is claiming a source it does not
 * have. The prompt forbids it; this is the check that makes the promise true when the model does it
 * anyway, because the app renders anything source-shaped as if the server had verified it.
 */
export function claimsReligiousSource(answer: string): boolean {
  return /رواه\s|صحيح البخاري|صحيح مسلم|سنن أبي داود|قال النبي|قال الرسول|قال الله|يقول الله|ذكر المصدر|سورة\s+[\u0600-\u06FF]|\b(q|f|h|s):\d/.test(
    answer,
  );
}

/** The model's own classification, or null when it did not give one. */
export function kindOf(raw: unknown): "religious" | "general" | null {
  const kind = (raw as { kind?: unknown } | null)?.kind;
  if (typeof kind !== "string") return null;
  const value = kind.trim().toLowerCase();
  return value === "general" || value === "religious" ? value : null;
}

/**
 * Retrieval, then the model, then the guard. The order matters: when the corpus has nothing to
 * offer, the model is never called, so a question we cannot answer costs nothing and cannot
 * come back as prose from memory.
 */
export async function answerQuestion(env: any, question: string, history: Turn[]): Promise<AnswerPayload> {
  const found = await searchGrounding(env, question);
  // Surah facts first: when somebody asks how many ayat a surah has, the fact is the answer and the
  // verses are noise.
  // Surah facts answer a question about the corpus; fiqh passages answer "what is the ruling" with
  // the schools' own words; verses and hadith are the evidence underneath both. In that order, so a
  // long fiqh passage cannot push the fact or the verse that the question turns on out of the prompt.
  const candidates: GroundingSource[] = [...found.surah, ...found.fiqh, ...found.quran, ...found.hadith];
  const shown = candidates.map((source) => source.id);
  // The log line that makes a decline diagnosable from the outside: what retrieval offered, and
  // what the model did with it. Without it, "the corpus does not cover this" and "our search
  // cannot find it" look identical.
  const log = (status: string, reason: string | null) =>
    console.log(
      JSON.stringify({ event: "assistant_retrieval", question: question.slice(0, 200), shown, status, decline_reason: reason }),
    );
  // A question whose wording is plainly religious is answered from the corpus or not at all. This is
  // the only place the classification is forced, and it only ever forces the sourced path.
  const forcedReligious = looksReligious(question);
  const path = decidePath(candidates.length, forcedReligious);
  if (path === "decline_no_source") {
    log("declined", "no_source");
    return decline("no_source", 0);
  }

  const startedAt = Date.now();
  const shortlist = shortlistOf(candidates);
  const ids = shortlist.map((c) => c.id);
  // With nothing retrieved, the only question worth asking the model is the general one: a religious
  // question with no candidate cannot be answered from the corpus, and asking anyway only invites
  // prose with a verse number invented at the end of it.
  const mode: "religious" | "general" = path === "ask_general" ? "general" : "religious";
  let raw = await callModel(env, question, history, shortlist, false, mode);

  // The model read the question as a general one. Unless the wording says otherwise, that is what
  // it is: an answer from general knowledge, with no source, no claim of one, and the note that
  // says so. A general answer never carries sources - if the model cited something anyway, the
  // citation is dropped rather than shown, because the app would render it as a religious source.
  if (kindOf(raw) === "general" && !forcedReligious) {
    const answer = String((raw as { answer?: unknown }).answer ?? "").trim();
    if (answer && claimsReligiousSource(answer)) {
      // The model said "general" and then cited scripture anyway. That answer cannot go out as
      // general, and it was not built from the corpus either, so it is not shown at all.
      console.warn(JSON.stringify({ event: "assistant_general_cited_source", question: question.slice(0, 120) }));
      log("declined", "unverified");
      return decline("unverified", candidates.length);
    }
    if (answer) {
      const limited = /لا أعرف|لا أستطيع|لست متأكد|لا تتوفر|الله أعلم/.test(answer);
      log("general", null);
      return {
        status: "general",
        answer,
        sources: [],
        credits: [],
        confidence: limited ? "limited" : "high",
        sourced: false,
        decline_reason: null,
        retrieval_found: candidates.length,
        disclaimer_ar: GENERAL_NOTE,
      };
    }
  }

  // Nothing was retrieved and the model did not read the question as general either: there is
  // nothing to answer a religious question from.
  if (!candidates.length) {
    log("declined", "insufficient");
    return decline("insufficient", 0);
  }
  let outcome = await verifyGroundedAnswer(env, raw, { candidates: ids });
  // Retrieval found something and the model refused it. Asking once more, told plainly that these
  // sources are on the subject, turns most of those into a grounded answer; a question the corpus
  // truly does not cover still comes back refused, which is the only case worth refusing.
  if ((!outcome.ok || !outcome.sources.length) && shortlist.length > 0 && Date.now() - startedAt < 4000) {
    console.log(JSON.stringify({ event: "assistant_repair", reason: outcome.ok ? "no_sources" : outcome.reason }));
    raw = await callModel(env, question, history, shortlist, true);
    outcome = await verifyGroundedAnswer(env, raw, { candidates: ids });
  }
  if (!outcome.ok) {
    console.warn(
      JSON.stringify({ event: "assistant_answer_refused", reason: outcome.reason, detail: outcome.detail ?? null }),
    );
    log("declined", "unverified");
    return decline("unverified", candidates.length);
  }
  // The model had candidates and said none of them answer the question. That is a decline, but a
  // different one from "retrieval found nothing", and the difference is worth keeping in the log.
  if (!outcome.sources.length) {
    log("declined", "insufficient");
    return decline("insufficient", candidates.length);
  }

  const limited = /عالم|لا أستطيع|الله أعلم|لست متأكد/.test(outcome.answer);
  log("grounded", null);
  return {
    status: "grounded",
    answer: outcome.answer,
    sources: outcome.sources,
    credits: creditsOf(outcome.sources),
    confidence: limited ? "limited" : "high",
    sourced: true,
    decline_reason: null,
    retrieval_found: candidates.length,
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

/**
 * One question, answered.
 *
 * Exported because the app has two doors to it: `/v1/assistant/ask`, and `/api/assist` - the path
 * the page has been calling since before this server had an assistant. One implementation, two
 * names, so a client on either path gets the same answer, the same refusals and the same 429.
 */
export async function askOnce(c: any) {
  const { user } = auth(c);
  const dailyLimit = Number(c.env.ASSISTANT_DAILY_LIMIT ?? 30);
  await enforceRateLimit(c.env, "assistant-daily", user.id, dailyLimit, 86400);
  await enforceRateLimit(c.env, "assistant-minute", user.id, 12, 60);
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
}

assistant.post("/assistant/ask", requireAuth, askOnce);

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
            sourced: result.sourced,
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
