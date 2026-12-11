/**
 * Grounding: the corpus lookup and the guard that decides whether a model answer may be shown.
 *
 * The rule this file exists to enforce is narrow: the model may choose which stored verse or
 * hadith answers a question, and it may write prose around them, but every religious text the
 * person reads comes from the corpus, copied here on the server. If the model quotes something
 * that is not in the corpus, or cites a reference that does not exist, the answer is thrown away.
 */
import type { Env } from "../env";

export const QURAN_SOURCE = "Tanzil Project";
export const QURAN_SOURCE_URL = "https://tanzil.net";
export const QURAN_NOTICE =
  "النص القرآني: مشروع تنزيل (Tanzil Project) — tanzil.net — رخصة المشاع الإبداعي نَسب المُصنَّف 3.0. النص منقول كما هو دون تغيير.";
export const HADITH_SOURCE = "HadeethEnc.com";
export const HADITH_SOURCE_URL = "https://hadeethenc.com";
export const HADITH_NOTICE =
  "المصدر: HadeethEnc.com — hadeethenc.com — النص والدرجة والتخريج كما وردوا عندهم دون تغيير.";

/** Words that carry no retrieval signal in a religious question. Kept identical to scripts/lib/normalize.mjs. */
export const STOPWORDS = new Set([
  "من", "في", "علي", "الي", "عن", "مع", "او", "ام", "ثم", "قد", "كل", "بعض", "بعد", "قبل",
  "بين", "عند", "اذا", "ان", "انه", "انها", "لا", "لم", "لن", "ما", "ماذا", "لماذا", "كيف",
  "متي", "اين", "هل", "هو", "هي", "هم", "هما", "نحن", "انا", "انت", "كان", "كانت", "يكون",
  "هذا", "هذه", "ذلك", "تلك", "التي", "الذي", "الذين", "يا", "قال", "يقول", "قيل", "ايضا",
  "لكن", "حتي", "فقط", "جدا", "شي", "شيء", "الامر", "حول", "خلال", "ضد", "وفق", "نفس",
]);

/** Strips what does not change meaning for matching: harakat, tatweel, alef/ya/ta variants. */
export function normalizeArabic(input: string): string {
  return String(input ?? "")
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, "")
    .replace(/[\u0622\u0623\u0625\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064A")
    .replace(/\u0629/g, "\u0647")
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function queryTokens(question: string, max = 12): string[] {
  const seen = new Set<string>();
  for (const token of normalizeArabic(question).split(" ")) {
    if (token.length < 3) continue;
    if (STOPWORDS.has(token)) continue;
    seen.add(token);
  }
  return [...seen].slice(0, max);
}

/** «الصلاة» should find «صلاة»: drop only the definite article, nothing else. */
export function tokenAlternatives(token: string): string[] {
  const out = [token];
  if (token.startsWith("ال") && token.length > 4) out.push(token.slice(2));
  return out;
}

/**
 * The text that goes into the search index: the normalised text, then the same text with each
 * word's definite article removed. Indexing both forms is what lets a question say «صيام» and
 * find «الصيام» without guessing at Arabic morphology. Kept identical to scripts/lib/normalize.mjs.
 */
export function indexText(input: string): string {
  const normalised = normalizeArabic(input);
  const stripped = normalised
    .split(" ")
    .map((token) => (token.startsWith("\u0627\u0644") && token.length > 4 ? token.slice(2) : token))
    .join(" ");
  return normalised === stripped ? normalised : `${normalised} ${stripped}`;
}

/**
 * The credit that travels with a text, as a field rather than a footnote. The licence says the
 * source is named and linked wherever the text appears, so the object the client renders has no
 * shape in which the text exists without it.
 */
export interface Credit {
  required: true;
  label: string;
  url: string;
  notice: string;
}

export interface QuranSource {
  type: "quran";
  id: string;
  surah: number;
  ayah: number;
  surah_name: string;
  /** The reference as a person reads it: «سورة البقرة، الآية 183». */
  reference_ar: string;
  text: string;
  source: string;
  source_url: string;
  notice: string;
  credit: Credit;
}

export interface HadithSource {
  type: "hadith";
  id: string;
  collection: string;
  number: string;
  grade: string;
  attribution: string;
  /** The reference as a person reads it: «صحيح البخاري، حديث 1915». */
  reference_ar: string;
  text: string;
  explanation: string | null;
  source: string;
  source_url: string;
  notice: string;
  credit: Credit;
}

export type GroundingSource = QuranSource | HadithSource;
export type QuranHit = QuranSource & { matched: number };
export type HadithHit = HadithSource & { matched: number };

export interface SearchResult {
  tokens: string[];
  quran: QuranHit[];
  hadith: HadithHit[];
}

export interface SearchOptions {
  quran?: number;
  hadith?: number;
  /** Widen the candidate pool before scoring. Defaults are sized for one prompt. */
  pool?: number;
}

// Eight of each: enough that a verse matching one rare term but ranking low is still in front of
// the model, and small enough that a grounded prompt stays around 1,500 tokens.
const DEFAULT_LIMITS = { quran: 8, hadith: 8, pool: 40 };

export function creditFor(source: { source: string; source_url: string; notice: string }): Credit {
  return { required: true, label: source.source, url: source.source_url, notice: source.notice };
}

function rowToQuran(row: any): QuranSource {
  const source = {
    source: String(row.source),
    source_url: String(row.source_url),
    notice: String(row.notice),
  };
  return {
    type: "quran",
    id: row.id,
    surah: Number(row.surah),
    ayah: Number(row.ayah),
    surah_name: String(row.surah_name ?? ""),
    reference_ar: `سورة ${row.surah_name ?? ""}، الآية ${row.ayah}`,
    text: String(row.text),
    ...source,
    credit: creditFor(source),
  };
}

function rowToHadith(row: any): HadithSource {
  const source = {
    source: String(row.source),
    source_url: String(row.source_url),
    notice: String(row.notice),
  };
  return {
    type: "hadith",
    id: row.id,
    collection: String(row.collection),
    number: String(row.number),
    grade: String(row.grade),
    attribution: String(row.attribution ?? ""),
    reference_ar: `${row.collection}، حديث ${row.number}`,
    text: String(row.text),
    explanation: row.explanation ? String(row.explanation) : null,
    ...source,
    credit: creditFor(source),
  };
}

/** The MATCH expression: every term, or its article-less form, as a prefix. */
export function ftsQuery(tokens: string[]): string {
  const terms = new Set<string>();
  for (const token of tokens) for (const alt of tokenAlternatives(token)) terms.add(alt);
  return [...terms].map((term) => `"${term}"*`).join(" OR ");
}

/**
 * How much a term is worth, from how rare it is in the corpus: log((N + 1) / (df + 0.5)).
 * Without this, a word like «حكم» drags in every verse containing «حكمة», and the verse that
 * actually answers the question ranks below them. The count is taken from the index itself, so
 * it measures what the prefix query will really match, not what the exact word appears as.
 */
export async function termWeights(env: Env, tokens: string[]): Promise<Map<string, number>> {
  if (!tokens.length) return new Map();
  const total = await corpusDocs(env);
  const entries = await Promise.all(
    tokens.map(async (token) => {
      const row = await env.DB.prepare(`SELECT count(*) AS n FROM grounding_search WHERE grounding_search MATCH ?`)
        .bind(ftsQuery([token]))
        .first<{ n: number }>();
      const df = Number(row?.n ?? 0);
      return [token, Math.log((total + 1) / (df + 0.5))] as const;
    }),
  );
  return new Map(entries);
}

/** Corpus size, read once per isolate: it only changes when the ingest runs. */
let corpusDocsCache: number | null = null;
async function corpusDocs(env: Env): Promise<number> {
  if (corpusDocsCache !== null) return corpusDocsCache;
  const row = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM grounding_quran) + (SELECT count(*) FROM grounding_hadith) AS n`,
  ).first<{ n: number }>();
  corpusDocsCache = Number(row?.n ?? 0);
  return corpusDocsCache;
}

async function searchKind(
  env: Env,
  kind: "quran" | "hadith",
  tokens: string[],
  weights: Map<string, number>,
  limit: number,
  pool: number,
): Promise<(QuranHit | HadithHit)[]> {
  const match = ftsQuery(tokens);
  if (!match) return [];
  const candidates = await env.DB.prepare(
    `SELECT doc, body, bm25(grounding_search) AS score
       FROM grounding_search
      WHERE grounding_search MATCH ? AND kind = ?
      ORDER BY score
      LIMIT ?`,
  )
    .bind(match, kind, pool)
    .all<{ doc: string; body: string; score: number }>();

  // A candidate has to answer a fair share of the question, not just one word of it: about half
  // the terms, minus one, and never less than one. The floor is a cost guard, not the final
  // say: the model still sees the candidates and may answer that they do not cover the question,
  // and an empty result is a decline rather than a licence to answer from memory.
  const floor = Math.max(1, Math.ceil(tokens.length / 2) - 1);
  const scored = (candidates.results ?? [])
    .map((row) => {
      const hits = tokens.filter((token) => tokenAlternatives(token).some((alt) => row.body.includes(alt)));
      const weight = hits.reduce((sum, token) => sum + (weights.get(token) ?? 1), 0);
      return { id: row.doc, matched: hits.length, weight, score: row.score };
    })
    .filter((row) => row.matched >= floor)
    .sort((a, b) => b.weight - a.weight || a.score - b.score)
    .slice(0, limit);
  if (!scored.length) return [];

  const placeholders = scored.map(() => "?").join(",");
  const table = kind === "quran" ? "grounding_quran" : "grounding_hadith";
  const rows = await env.DB.prepare(`SELECT * FROM ${table} WHERE id IN (${placeholders})`)
    .bind(...scored.map((row) => row.id))
    .all<any>();
  const byId = new Map<string, any>((rows.results ?? []).map((row) => [row.id, row]));

  const hits: (QuranHit | HadithHit)[] = [];
  for (const entry of scored) {
    const row = byId.get(entry.id);
    if (!row) continue;
    if (kind === "quran") hits.push({ ...rowToQuran(row), matched: entry.matched });
    else hits.push({ ...rowToHadith(row), matched: entry.matched });
  }
  return hits;
}

/**
 * Retrieval for one question. Returns nothing at all when the corpus has nothing relevant;
 * the caller must treat an empty result as "we have no source for this", never as a reason to
 * let the model answer from memory.
 */
export async function searchGrounding(env: Env, question: string, options: SearchOptions = {}): Promise<SearchResult> {
  const tokens = queryTokens(question);
  if (!tokens.length) return { tokens, quran: [], hadith: [] };
  const limits = { ...DEFAULT_LIMITS, ...options };
  const weights = await termWeights(env, tokens);
  const [quran, hadith] = await Promise.all([
    searchKind(env, "quran", tokens, weights, limits.quran, limits.pool),
    searchKind(env, "hadith", tokens, weights, limits.hadith, limits.pool),
  ]);
  return { tokens, quran: quran as QuranHit[], hadith: hadith as HadithHit[] };
}

/** One stored reference by id, for rendering a source the app already has. */
export async function getGroundingSource(env: Env, id: string): Promise<GroundingSource | null> {
  if (!/^[qh]:[\w:]+$/.test(id)) return null;
  const table = id.startsWith("q:") ? "grounding_quran" : "grounding_hadith";
  const row = await env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<any>();
  if (!row) return null;
  return id.startsWith("q:") ? rowToQuran(row) : rowToHadith(row);
}

export interface ModelAnswer {
  answer: string;
  cites: string[];
  insufficient: boolean;
}

export type GuardOutcome =
  | { ok: true; answer: string; sources: GroundingSource[] }
  | { ok: false; reason: GuardReason; detail?: string };

export type GuardReason =
  | "malformed"
  | "no_cites"
  | "unknown_cite"
  | "cite_not_offered"
  | "quote_not_in_corpus";

const QUOTE_PATTERNS = [/«([^»]+)»/g, /﴿([^﴾]+)﴾/g, /"([^"]+)"/g, /“([^”]+)”/g];
const MIN_QUOTE_TOKENS = 3;

/** The quoted spans of an answer, split on ellipses, long enough to be a real quotation. */
export function extractQuotes(answer: string): string[] {
  const quotes: string[] = [];
  for (const pattern of QUOTE_PATTERNS) {
    for (const match of answer.matchAll(pattern)) {
      const captured = match[1];
      if (!captured) continue;
      for (const fragment of captured.split(/\.\.\.|…/)) {
        const normalised = normalizeArabic(fragment);
        if (normalised.split(" ").filter(Boolean).length >= MIN_QUOTE_TOKENS) quotes.push(normalised);
      }
    }
  }
  return quotes;
}

/**
 * The guard. Takes what the model returned and the ids it was offered, and either produces the
 * sources the app may show or refuses the whole answer.
 *
 * Refusals are loud on purpose: the caller logs the reason, shows the person a decline message,
 * and does not cache the answer.
 */
export async function verifyGroundedAnswer(
  env: Env,
  raw: unknown,
  options: { candidates?: string[] } = {},
): Promise<GuardOutcome> {
  const value = raw as Partial<ModelAnswer> | null;
  if (!value || typeof value.answer !== "string" || !value.answer.trim()) {
    return { ok: false, reason: "malformed", detail: "answer missing" };
  }
  if (!Array.isArray(value.cites) || value.cites.some((id) => typeof id !== "string")) {
    return { ok: false, reason: "malformed", detail: "cites missing" };
  }
  if (typeof value.insufficient !== "boolean") {
    return { ok: false, reason: "malformed", detail: "insufficient missing" };
  }
  if (value.insufficient) {
    if (value.cites.length) return { ok: false, reason: "malformed", detail: "insufficient with cites" };
    return { ok: true, answer: value.answer.trim(), sources: [] };
  }
  if (!value.cites.length) return { ok: false, reason: "no_cites" };

  const offered = options.candidates ? new Set(options.candidates) : null;
  const sources: GroundingSource[] = [];
  for (const id of [...new Set(value.cites)]) {
    if (offered && !offered.has(id)) return { ok: false, reason: "cite_not_offered", detail: id };
    const source = await getGroundingSource(env, id);
    if (!source) return { ok: false, reason: "unknown_cite", detail: id };
    sources.push(source);
  }

  // A quote may match the hadith text or the source's own explanation: both are the source's
  // words, verbatim. What it may never do is match nothing.
  const corpus = sources.map((source) =>
    normalizeArabic(source.type === "hadith" && source.explanation ? `${source.text} ${source.explanation}` : source.text),
  );
  for (const quote of extractQuotes(value.answer)) {
    if (!corpus.some((text) => text.includes(quote))) {
      return { ok: false, reason: "quote_not_in_corpus", detail: quote.slice(0, 60) };
    }
  }
  return { ok: true, answer: value.answer.trim(), sources };
}
