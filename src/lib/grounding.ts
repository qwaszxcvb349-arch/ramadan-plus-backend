/**
 * Grounding: the corpus lookup and the guard that decides whether a model answer may be shown.
 *
 * The rule this file exists to enforce is narrow: the model may choose which stored verse or
 * hadith answers a question, and it may write prose around them, but every religious text the
 * person reads comes from the corpus, copied here on the server. If the model quotes something
 * that is not in the corpus, or cites a reference that does not exist, the answer is thrown away.
 */
import type { Env } from "../env";
import { type EmbedFn, aiEmbedder, cosine, dequantize, fromBase64 } from "./embeddings";

export const QURAN_SOURCE = "Tanzil Project";
export const QURAN_SOURCE_URL = "https://tanzil.net";
export const QURAN_NOTICE =
  "النص القرآني: مشروع تنزيل (Tanzil Project) — tanzil.net — رخصة المشاع الإبداعي نَسب المُصنَّف 3.0. النص منقول كما هو دون تغيير.";
export const HADITH_SOURCE = "HadeethEnc.com";
export const HADITH_SOURCE_URL = "https://hadeethenc.com";
export const FIQH_NOTICE =
  "بداية المجتهد ونهاية المقتصد لابن رشد الحفيد (ت 595هـ) — من مجموعة OpenITI (openiti.org)، مشروع KITAB — رخصة المشاع الإبداعي نَسب المُصنَّف - غير تجاري - الترخيص بالمثل 4.0 (CC BY-NC-SA 4.0). النص منقول كما هو دون تغيير.";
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

/**
 * The words the corpus uses for the same thing. A person asks about «السحور»; the verse that
 * settles when it ends says «حتى يتبين لكم الخيط الأبيض من الخيط الأسود من الفجر» and never uses the
 * word. Without this the question retrieves fiqh about prayer times and nothing about eating before
 * dawn, and the assistant refuses a question the corpus answers plainly.
 */
const QUERY_EXPANSIONS: { match: RegExp; add: string[] }[] = [
  { match: /سحور/, add: ["الفجر", "الخيط", "يتبين"] },
  { match: /ليل[ةه] القدر/, add: ["القدر", "شهر", "نزل"] },
];

export function queryTokens(question: string, max = 12): string[] {
  const normalized = normalizeArabic(question);
  const seen = new Set<string>();
  for (const token of normalized.split(" ")) {
    if (token.length < 3) continue;
    if (STOPWORDS.has(token)) continue;
    seen.add(token);
  }
  for (const rule of QUERY_EXPANSIONS) {
    if (!rule.match.test(normalized)) continue;
    for (const extra of rule.add) seen.add(extra);
  }
  return [...seen].slice(0, max);
}

/**
 * A light Arabic stemmer, not a morphological analyser. Arabic asks the same question in many
 * shapes («ناسي»، «ناسيًا»، «نسي») and an index that only knows the exact word misses most of
 * them. Every word is indexed in up to four forms and every query word is tried in the same
 * forms, strongest first:
 *
 *   1.0  the normalised word itself
 *   0.9  without its definite article
 *   0.7  light stem: one prefix and one suffix folded away
 *   0.15 the stem with its internal long vowels and hamza carriers dropped, which is as close to
 *        a root as this gets without pretending to be one («ناسي» and «نسي» both become «نسي»)
 *
 * The weights are why folding too much is survivable: a document that only matches on the folded
 * form ranks well below one that matches the word itself, and rarity weighting still applies. The
 * folded form earns little score on purpose: it is there so a word can be *found*, and the rarest
 * word of a question gets its own search below so a folded match still reaches the model. A form
 * shorter than three letters is never used, because short forms match everything. Kept identical
 * to scripts/lib/normalize.mjs, and tests/grounding.test.ts fails if they drift.
 */
const PREFIXES = ["وال", "بال", "كال", "فال", "ال", "و", "ف", "ب", "ك", "ل"];
const SUFFIXES = ["هما", "كما", "ها", "هم", "هن", "كم", "نا", "ات", "ان", "ون", "ين", "يه", "ية", "ه", "ة", "ي", "ك", "ا", "و", "ن", "ت"];
const WEAK = /[\u0627\u0648\u064A]/;
const HAMZA_CARRIERS = /[\u0621\u0624\u0626]/g;

/** One prefix and one suffix, never leaving fewer than three letters. */
export function lightStem(token: string): string {
  let stem = token;
  for (const prefix of PREFIXES) {
    if (stem.startsWith(prefix) && stem.length - prefix.length >= 3) {
      stem = stem.slice(prefix.length);
      break;
    }
  }
  for (const suffix of SUFFIXES) {
    if (stem.endsWith(suffix) && stem.length - suffix.length >= 3) {
      stem = stem.slice(0, -suffix.length);
      break;
    }
  }
  return stem;
}

/** The stem with internal long vowels and hamza carriers dropped: «ناسي» → «نسي». */
export function fold(stem: string): string {
  let out = "";
  for (let i = 0; i < stem.length; i++) {
    const ch = stem[i] as string;
    if (WEAK.test(ch) && i < stem.length - 1) continue;
    if (HAMZA_CARRIERS.test(ch)) continue;
    out += ch;
  }
  return out.length >= 3 ? out : stem;
}

export interface MatchForm {
  form: string;
  weight: number;
}

export function matchForms(token: string): MatchForm[] {
  const forms: MatchForm[] = [];
  const seen = new Set<string>();
  const add = (form: string, weight: number) => {
    if (!form || form.length < 3 || seen.has(form)) return;
    seen.add(form);
    forms.push({ form, weight });
  };
  add(token, 1);
  if (token.startsWith("\u0627\u0644") && token.length > 4) add(token.slice(2), 0.9);
  const stemmed = lightStem(token);
  add(stemmed, 0.7);
  add(fold(stemmed), 0.15);
  return forms;
}

export function indexForms(token: string): string[] {
  return matchForms(token).map((entry) => entry.form);
}

/**
 * The text that goes into the search index: the normalised text, then every folded form of every
 * word. Indexing the folds rather than folding the query alone is what keeps the two sides
 * identical: one function decides what a word looks like, for the corpus and for the question.
 */
export function indexText(input: string): string {
  const normalised = normalizeArabic(input);
  const extras: string[] = [];
  for (const token of normalised.split(" ")) {
    if (token.length < 3) continue;
    for (const form of indexForms(token)) if (form !== token) extras.push(form);
  }
  const unique = [...new Set(extras)];
  return unique.length ? `${normalised} ${unique.join(" ")}` : normalised;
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

/**
 * A surah fact: how many verses a surah has, where it was revealed, and which is the longest. Not
 * scripture and not a hadith - a fact about the corpus itself, cited so the assistant can answer
 * "how many ayat are in Al-Baqarah" with a number it did not invent.
 */
export interface SurahSource {
  type: "surah";
  id: string;
  surah: number;
  surah_name: string;
  ayas: number;
  place: string;
  /** The reference as a person reads it: «سورة البقرة». */
  reference_ar: string;
  text: string;
  source: string;
  source_url: string;
  notice: string;
  credit: Credit;
}

/**
 * A fiqh passage: the book's own words on a question, with the chapter it sits in and the work it
 * came from. This is where the schools' positions live - a verse states a rule, a fiqh book records
 * who held which reading of it - so it is the source that lets the assistant attribute a position
 * instead of issuing a ruling of its own.
 */
export interface FiqhSource {
  type: "fiqh";
  id: string;
  book: string;
  author: string;
  /** The author's death year in AH, because that is how these works are dated and cited. */
  died: number | null;
  /** Which school the passage speaks for, or «مقارن» when the work reports several. */
  school: string;
  /** «كتاب الطهارة / باب الوضوء»: the book's own headings, so the reader can place the passage. */
  section: string;
  /** The reference as a person reads it: «بداية المجتهد — كتاب الطهارة». */
  reference_ar: string;
  text: string;
  source: string;
  source_url: string;
  notice: string;
  credit: Credit;
}

export type GroundingSource = QuranSource | HadithSource | SurahSource | FiqhSource;
export type QuranHit = QuranSource & { matched: number };
export type HadithHit = HadithSource & { matched: number };
export type SurahHit = SurahSource & { matched: number };
export type FiqhHit = FiqhSource & { matched: number };

export interface SearchResult {
  tokens: string[];
  quran: QuranHit[];
  hadith: HadithHit[];
  surah: SurahHit[];
  fiqh: FiqhHit[];
}

export interface SearchOptions {
  quran?: number;
  hadith?: number;
  surah?: number;
  fiqh?: number;
  /** Widen the candidate pool before scoring. Defaults are sized for one prompt. */
  pool?: number;
  /**
   * Injected in tests. Omit to use Workers AI; pass null to force the lexical path, which is also
   * what happens when the binding is missing or the embedding call fails.
   */
  embed?: EmbedFn | null;
}

/**
 * How much of the final order comes from meaning rather than from matching words. Tuned against
 * the named cases: at 0.8 the fasting question lost 2:183 to a verse that is merely close in
 * meaning, so the lexical ranking now keeps its own picks and the vector only reorders and adds.
 */
const VECTOR_WEIGHT = 0.8;
const LEXICAL_WEIGHT = 0.2;

/**
 * The mix between the two stages, measured on the named cases rather than guessed.
 *
 * The index's first four picks per kind always go in front of the model, in the index's order:
 * the fasting question keeps 2:183 that way. The remaining slots are filled from the union of both
 * stages by the weighted score, which is what puts the hadith that answers «أفطر ناسيًا»
 * (Bukhari 1933) in front of the model when the index ranks it below its first eight.
 */
const LEXICAL_GUARANTEED = 8;
/** How many slots the union of both stages may fill beyond the index's own eight. */
const FILLED_BY_MIX = 4;

// Eight of each: enough that a verse matching one rare term but ranking low is still in front of
// the model, and small enough that a grounded prompt stays around 1,500 tokens.
// Fiqh passages are longer than a verse, so fewer of them fit in the same prompt: six passages of
// about 750 characters is the point where the prompt still leaves room for the model to write.
const DEFAULT_LIMITS = { quran: 12, hadith: 12, surah: 4, fiqh: 6, pool: 40 };

/** How many extra sources coverage may add on top of the ranked list. */
const COVERAGE_EXTRA = 5;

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
  for (const token of tokens) for (const form of matchForms(token)) terms.add(form.form);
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
  kind: "quran" | "hadith" | "surah" | "fiqh",
  tokens: string[],
  weights: Map<string, number>,
  limit: number,
  pool: number,
): Promise<(QuranHit | HadithHit | SurahHit | FiqhHit)[]> {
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
      const hit: string[] = [];
      const forms = new Map<string, string[]>();
      let weight = 0;
      for (const token of tokens) {
        let best = 0;
        const matchedForms: string[] = [];
        for (const form of matchForms(token)) {
          if (!row.body.includes(form.form)) continue;
          matchedForms.push(form.form);
          best = Math.max(best, form.weight);
        }
        if (best > 0) {
          hit.push(token);
          forms.set(token, matchedForms);
          weight += (weights.get(token) ?? 1) * best;
        }
      }
      return { id: row.doc, matched: hit.length, hit, forms, weight, score: row.score };
    })
    .filter((row) => row.matched >= floor)
    .sort((a, b) => b.weight - a.weight || a.score - b.score);

  // Coverage: the best document for every word of the question gets in front of the model, even
  // when it matches only that word. Ranking alone buries the specific verse or hadith under
  // documents that match two common words, which is how «أفطر ناسيًا» lost Bukhari 1933.
  // Diversity: at most two documents may share the same set of matched words. Without it the list
  // fills with near-duplicates that happen to contain the same two common words, and a document
  // matching one specific word never gets in front of the model at all.
  const selected: typeof scored = [];
  const signatures = new Map<string, number>();
  for (const row of scored) {
    const signature = [...row.hit].sort().join("|");
    const used = signatures.get(signature) ?? 0;
    if (used >= 2) continue;
    signatures.set(signature, used + 1);
    selected.push(row);
    if (selected.length >= limit) break;
  }
  if (selected.length < limit) {
    for (const row of scored) {
      if (selected.length >= limit) break;
      if (selected.some((entry) => entry.id === row.id)) continue;
      selected.push(row);
    }
  }
  const chosen = new Set(selected.map((row) => row.id));
  const byRarity = [...tokens].sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0));
  let added = 0;
  const take = (row: (typeof scored)[number] | undefined) => {
    if (!row || chosen.has(row.id) || added >= COVERAGE_EXTRA) return;
    chosen.add(row.id);
    selected.push(row);
    added += 1;
  };
  // The rarest word of a question is the most specific thing the person said, and a document that
  // matches only that word can still be the answer: «ناسيًا» in the question, «نسي» in the hadith.
  // Its five best matches get in front of the model regardless of how the rest of the question
  // scores, which is what a ranked list alone would bury.
  const rarest = byRarity[0];
  if (rarest) {
    const own = await env.DB.prepare(
      `SELECT doc FROM grounding_search WHERE grounding_search MATCH ? AND kind = ? ORDER BY bm25(grounding_search) LIMIT ?`,
    )
      .bind(ftsQuery([rarest]), kind, COVERAGE_EXTRA + 1)
      .all<{ doc: string }>();
    for (const row of own.results ?? []) {
      if (added >= COVERAGE_EXTRA) break;
      take(scored.find((entry) => entry.id === row.doc));
    }
  }
  // Then, any word of the question that nothing selected matches at all.
  for (const token of byRarity) {
    if (selected.some((row) => row.hit.includes(token))) continue;
    take(scored.find((row) => !chosen.has(row.id) && row.hit.includes(token)));
  }
  if (!selected.length) return [];

  const placeholders = selected.map(() => "?").join(",");
  const table =
    kind === "quran"
      ? "grounding_quran"
      : kind === "hadith"
        ? "grounding_hadith"
        : kind === "surah"
          ? "grounding_surah"
          : "grounding_fiqh";
  const rows = await env.DB.prepare(`SELECT * FROM ${table} WHERE id IN (${placeholders})`)
    .bind(...selected.map((row) => row.id))
    .all<any>();
  const byId = new Map<string, any>((rows.results ?? []).map((row) => [row.id, row]));

  const hits: (QuranHit | HadithHit | SurahHit | FiqhHit)[] = [];
  for (const entry of selected) {
    const row = byId.get(entry.id);
    if (!row) continue;
    if (kind === "quran") hits.push({ ...rowToQuran(row), matched: entry.matched });
    else if (kind === "hadith") hits.push({ ...rowToHadith(row), matched: entry.matched });
    else if (kind === "surah") hits.push({ ...rowToSurah(row), matched: entry.matched });
    else hits.push({ ...rowToFiqh(row), matched: entry.matched });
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
  if (!tokens.length) return { tokens, quran: [], hadith: [], surah: [], fiqh: [] };
  const limits = {
    quran: options.quran ?? DEFAULT_LIMITS.quran,
    hadith: options.hadith ?? DEFAULT_LIMITS.hadith,
    surah: options.surah ?? DEFAULT_LIMITS.surah,
    fiqh: options.fiqh ?? DEFAULT_LIMITS.fiqh,
    pool: options.pool ?? DEFAULT_LIMITS.pool,
  };
  const weights = await termWeights(env, tokens);
  const embed = options.embed === undefined ? aiEmbedder(env) : options.embed;

  // The lexical ranking runs either way. It is the whole answer when the embedding is unavailable,
  // and when it is available it decides which sources are guaranteed a place in the prompt.
  const lexical = Promise.all([
    searchKind(env, "quran", tokens, weights, limits.quran, limits.pool),
    searchKind(env, "hadith", tokens, weights, limits.hadith, limits.pool),
    // Surah facts are looked up, never embedded: there are 114 of them and they are a table.
    searchKind(env, "surah", tokens, weights, limits.surah, limits.pool),
    // Fiqh passages are lexical for now, and the proof ledger says so: the corpus has no stored
    // vectors yet, and an embedding stage that silently contributes nothing is worse than none.
    searchKind(env, "fiqh", tokens, weights, limits.fiqh, limits.pool),
  ]);

  // Meaning first: the embedding reorders the lexical candidates and adds the ones the index
  // ranked out of the prompt. If it is unavailable for any reason the lexical ranking below is the
  // whole answer, not an error.
  if (embed) {
    try {
      const vector = await embed(question);
      const [vectorQuran, vectorHadith] = await Promise.all([
        vectorRank(env, "quran", tokens, vector, limits.quran, limits.pool),
        vectorRank(env, "hadith", tokens, vector, limits.hadith, limits.pool),
      ]);
      if (vectorQuran.hits.length || vectorHadith.hits.length) {
        const [lexicalQuran, lexicalHadith, lexicalSurah, lexicalFiqh] = await lexical;
        return {
          tokens,
          quran: mergeRanked(lexicalQuran as QuranHit[], vectorQuran, limits.quran) as QuranHit[],
          hadith: mergeRanked(lexicalHadith as HadithHit[], vectorHadith, limits.hadith) as HadithHit[],
          surah: lexicalSurah as SurahHit[],
          fiqh: lexicalFiqh as FiqhHit[],
        };
      }
    } catch (error) {
      console.warn(
        JSON.stringify({ event: "grounding_embedding_failed", message: String((error as Error)?.message ?? error) }),
      );
    }
  }

  const [quran, hadith, surah, fiqh] = await lexical;
  return {
    tokens,
    quran: quran as QuranHit[],
    hadith: hadith as HadithHit[],
    surah: surah as SurahHit[],
    fiqh: fiqh as FiqhHit[],
  };
}

/** What the vector stage produced: the candidates it would show, and how close each one is. */
interface VectorRanking<T> {
  hits: T[];
  similarity: Map<string, number>;
}

/**
 * The lexical ranking keeps its own picks; the vector fills the remaining slots and orders the
 * whole list by how close it is in meaning. A source the index picked but the embedding ranked
 * low stays in the list, at the end of it, rather than disappearing because a closer-sounding
 * verse took its slot.
 */
export function mergeRanked<T extends { id: string }>(
  lexical: T[],
  ranking: VectorRanking<T>,
  limit: number,
): T[] {
  // The index's own picks are guaranteed, in the index's order. The slots left over belong to the
  // meaning stage, ordered by how close it found each source, which is the whole point of having a
  // second stage: it is there to add what the index missed, not to re-vote on what it found.
  const guaranteed = lexical.slice(0, Math.min(LEXICAL_GUARANTEED, limit));
  const chosen = new Set(guaranteed.map((hit) => hit.id));
  const fillSlots = Math.min(FILLED_BY_MIX, Math.max(0, limit - guaranteed.length));
  const filled: T[] = [];
  const seen = new Set<string>();
  for (const hit of ranking.hits) {
    if (filled.length >= fillSlots) break;
    if (chosen.has(hit.id) || seen.has(hit.id)) continue;
    seen.add(hit.id);
    filled.push(hit);
  }
  return [...guaranteed, ...filled];
}

/** Vectors for a set of ids, dequantised. Missing ids are simply absent from the map. */
async function loadVectors(env: Env, ids: string[]): Promise<Map<string, Float32Array>> {
  const out = new Map<string, Float32Array>();
  for (let start = 0; start < ids.length; start += 90) {
    const chunk = ids.slice(start, start + 90);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await env.DB.prepare(`SELECT id, scale, vec FROM grounding_vectors WHERE id IN (${placeholders})`)
      .bind(...chunk)
      .all<{ id: string; scale: number; vec: string }>();
    for (const row of rows.results ?? []) out.set(row.id, dequantize(fromBase64(row.vec), Number(row.scale)));
  }
  return out;
}

/**
 * The vector stage: the lexical index chooses what is worth looking at (a few hundred candidates),
 * and the embedding chooses the order. Both signals are kept, weighted, so an exact phrase still
 * wins its exact match even when the meaning is close.
 */
async function vectorRank(
  env: Env,
  kind: "quran" | "hadith",
  tokens: string[],
  queryVector: Float32Array,
  limit: number,
  pool: number,
): Promise<VectorRanking<QuranHit | HadithHit>> {
  const empty: VectorRanking<QuranHit | HadithHit> = { hits: [], similarity: new Map() };
  const match = ftsQuery(tokens);
  if (!match) return empty;
  const candidates = await env.DB.prepare(
    `SELECT doc, body FROM grounding_search WHERE grounding_search MATCH ? AND kind = ? ORDER BY bm25(grounding_search) LIMIT ?`,
  )
    .bind(match, kind, pool)
    .all<{ doc: string; body: string }>();
  const rows = candidates.results ?? [];
  if (!rows.length) return empty;

  const vectors = await loadVectors(env, rows.map((row) => row.doc));
  if (!vectors.size) return empty;

  const scored = rows
    .filter((row) => vectors.has(row.doc))
    .map((row) => {
      const similarity = (cosine(queryVector, vectors.get(row.doc)!) + 1) / 2;
      const matched = tokens.filter((token) => matchForms(token).some((form) => row.body.includes(form.form))).length;
      const lexical = tokens.length ? matched / tokens.length : 0;
      return { id: row.doc, matched, similarity, score: VECTOR_WEIGHT * similarity + LEXICAL_WEIGHT * lexical };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  const table = kind === "quran" ? "grounding_quran" : "grounding_hadith";
  const placeholders = scored.map(() => "?").join(",");
  const content = await env.DB.prepare(`SELECT * FROM ${table} WHERE id IN (${placeholders})`)
    .bind(...scored.map((row) => row.id))
    .all<any>();
  const byId = new Map<string, any>((content.results ?? []).map((row) => [row.id, row]));

  const hits: (QuranHit | HadithHit)[] = [];
  const similarity = new Map<string, number>();
  for (const entry of scored) {
    const row = byId.get(entry.id);
    if (!row) continue;
    similarity.set(entry.id, entry.similarity);
    if (kind === "quran") hits.push({ ...rowToQuran(row), matched: entry.matched });
    else hits.push({ ...rowToHadith(row), matched: entry.matched });
  }
  return { hits, similarity };
}

/** One stored reference by id, for rendering a source the app already has. */
export async function getGroundingSource(env: Env, id: string): Promise<GroundingSource | null> {
  if (!/^[qhsf]:[\w:]+$/.test(id)) return null;
  const table = id.startsWith("q:")
    ? "grounding_quran"
    : id.startsWith("h:")
      ? "grounding_hadith"
      : id.startsWith("s:")
        ? "grounding_surah"
        : "grounding_fiqh";
  const row = await env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<any>();
  if (!row) return null;
  if (id.startsWith("q:")) return rowToQuran(row);
  if (id.startsWith("h:")) return rowToHadith(row);
  if (id.startsWith("s:")) return rowToSurah(row);
  return rowToFiqh(row);
}

/** One row of grounding_surah, in the same shape as the other two kinds. */
export function rowToSurah(row: any): SurahSource {
  return {
    type: "surah",
    id: row.id,
    surah: row.surah,
    surah_name: row.name_ar,
    ayas: row.ayas,
    place: row.place ?? "",
    reference_ar: `سورة ${row.name_ar}`,
    text: row.text,
    source: row.source,
    source_url: row.source_url,
    notice: row.notice,
    credit: { required: true, label: row.source, url: row.source_url, notice: row.notice },
  };
}

/** One row of grounding_fiqh, in the same shape as the other kinds. */
export function rowToFiqh(row: any): FiqhSource {
  const source = {
    source: String(row.source),
    source_url: String(row.source_url),
    notice: String(row.notice),
  };
  const section = String(row.section ?? "");
  return {
    type: "fiqh",
    id: row.id,
    book: String(row.book),
    author: String(row.author),
    died: row.died === null || row.died === undefined ? null : Number(row.died),
    school: String(row.school),
    section,
    reference_ar: section ? `${row.book} — ${section}` : String(row.book),
    text: String(row.text),
    ...source,
    credit: creditFor(source),
  };
}

export interface ModelAnswer {
  answer: string;
  cites: string[];
  insufficient: boolean;
}

export type GuardOutcome =
  | { ok: true; answer: string; sources: GroundingSource[]; refusal?: boolean }
  | { ok: false; reason: GuardReason; detail?: string };

/**
 * The phrases a model uses when it is telling you it could not answer.
 *
 * A model that cites a source and then writes "لم أجد في المصادر..." has produced a refusal, not a
 * grounded answer, and the difference matters: the app draws a refusal and a sourced answer
 * differently, and dressing the first as the second is the one failure this guard must never allow.
 */
const REFUSAL_PATTERNS = [
  /لم\s+أجد/,
  /لم\s+نجد/,
  /لم\s+أعثر/,
  /لا\s+يوجد\s+في\s+(?:المصادر|النص|المعطيات)/,
  /لم\s+يرد\s+في/,
  /لا\s+تذكر\s+(?:المصادر|النصوص)/,
  /لا\s+تحتوي\s+(?:المصادر|النصوص)/,
  /لم\s+يتضمن\s+(?:المصدر|النص)/,
  /المصادر\s+المتاحة\s+لا\s+تتضمن/,
];

/** True when the answer is a refusal wearing a citation, however politely it is worded. */
export function isRefusalAnswer(answer: string): boolean {
  return REFUSAL_PATTERNS.some((pattern) => pattern.test(answer));
}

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

/** Where each quoted span sits in the answer, so it can be replaced by the source's own text. */
export function quoteSpans(
  answer: string,
): { start: number; end: number; text: string; outerStart: number; outerEnd: number }[] {
  const spans: { start: number; end: number; text: string; outerStart: number; outerEnd: number }[] = [];
  for (const pattern of QUOTE_PATTERNS) {
    for (const match of answer.matchAll(pattern)) {
      const inner = match[1];
      if (!inner) continue;
      const at = match.index ?? 0;
      const start = at + match[0].indexOf(inner);
      spans.push({ start, end: start + inner.length, text: inner, outerStart: at, outerEnd: at + match[0].length });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

/**
 * Whether a quotation is the source's text with a word dropped or added inside it, which is the
 * commonest way a model damages a verse it means to quote. Words must appear in order, almost all
 * of them, and only one or two may be missing: a text that merely shares vocabulary does not pass.
 */
export function nearMatch(text: string, quote: string): boolean {
  const words = quote.split(" ").filter(Boolean);
  if (words.length < 5) return false;
  let position = 0;
  let found = 0;
  for (const word of words) {
    const at = text.indexOf(word, position);
    if (at === -1) continue;
    found += 1;
    position = at + word.length;
  }
  return words.length - found <= 2 && found / words.length >= 0.75;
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
    // A model that says "I could not answer" and also cites something is refusing, not lying about a
    // source: the cites are noise on a refusal, and the app must show a refusal. Dropping them here
    // turns a malformed reply into the correct outcome instead of a 503-shaped unverified decline.
    return { ok: true, answer: value.answer.trim(), sources: [], refusal: true };
  }
  if (!value.cites.length) return { ok: false, reason: "no_cites" };
  // Before anything is resolved: an answer that says it found nothing is a refusal. Returning it as
  // a grounded answer with sources is exactly the mislabelling this guard exists to prevent.
  if (isRefusalAnswer(value.answer)) {
    return { ok: true, answer: value.answer.trim(), sources: [], refusal: true };
  }

  const offered = options.candidates ? new Set(options.candidates) : null;
  const sources: GroundingSource[] = [];
  for (const id of [...new Set(value.cites)]) {
    if (offered && !offered.has(id)) return { ok: false, reason: "cite_not_offered", detail: id };
    const source = await getGroundingSource(env, id);
    if (!source) return { ok: false, reason: "unknown_cite", detail: id };
    sources.push(source);
  }

  // Scripture never reaches the person in the model's words. Every span the model put between
  // quotation marks is resolved to one offered source and then replaced, in the answer the server
  // builds, with that source's own text out of D1. The model writes prose and cites ids; the words
  // of a verse or a hadith are never its own. A span that resolves to no single offered source is
  // still a refusal, which is what keeps an invented hadith from finding a home.
  const sourceText = (source: GroundingSource): string =>
    normalizeArabic(source.type === "hadith" && source.explanation ? `${source.text} ${source.explanation}` : source.text);
  const spans = quoteSpans(value.answer);
  if (!spans.length) return { ok: true, answer: value.answer.trim(), sources };

  const cited = new Map(sources.map((source) => [source.id, source]));
  let offeredSources: GroundingSource[] | null = null;
  const loadOffered = async (): Promise<GroundingSource[]> => {
    if (offeredSources) return offeredSources;
    const list: GroundingSource[] = [...sources];
    for (const id of options.candidates ?? []) {
      if (cited.has(id)) continue;
      const source = await getGroundingSource(env, id);
      if (source) list.push(source);
    }
    offeredSources = list;
    return list;
  };

  const resolved = new Map<number, GroundingSource>();
  for (let index = 0; index < spans.length; index++) {
    const quote = normalizeArabic(spans[index]!.text);
    const exact = sources.filter((source) => sourceText(source).includes(quote));
    if (exact.length === 1) {
      resolved.set(index, exact[0]!);
      continue;
    }
    // A single word in quotation marks is emphasis, not a quotation: it cannot put words in a
    // source's mouth, and the model uses it constantly («مفضلا», «يُسن»). A span with two words or
    // more is a claim about a text and has to be found.
    if (!/\s/.test(spans[index]!.text)) continue;
    if (exact.length > 1) return { ok: false, reason: "quote_not_in_corpus", detail: quote.slice(0, 60) };

    const offered = await loadOffered();
    const holders = offered.filter((source) => !cited.has(source.id) && sourceText(source).includes(quote));
    if (holders.length > 1) return { ok: false, reason: "quote_not_in_corpus", detail: quote.slice(0, 60) };
    if (holders.length === 1) {
      const holder = holders[0]!;
      sources.push(holder);
      cited.set(holder.id, holder);
      resolved.set(index, holder);
      console.log(
        JSON.stringify({
          event: "assistant_cite_reattributed",
          cited: [...cited.keys()].filter((id) => id !== holder.id),
          attributed_to: holder.id,
          quote: quote.slice(0, 60),
        }),
      );
      continue;
    }

    // The model damaged a quotation it meant to copy. The source it belongs to is the one whose
    // text it nearly is, and the answer gets that source's text instead of the damaged span.
    const near = offered.filter((source) => nearMatch(sourceText(source), quote));
    if (near.length !== 1) return { ok: false, reason: "quote_not_in_corpus", detail: quote.slice(0, 60) };
    const holder = near[0]!;
    if (!cited.has(holder.id)) {
      sources.push(holder);
      cited.set(holder.id, holder);
    }
    resolved.set(index, holder);
    console.log(
      JSON.stringify({
        event: "assistant_quote_repaired",
        attributed_to: holder.id,
        quote: quote.slice(0, 60),
      }),
    );
  }

  let answer = value.answer;
  for (let index = spans.length - 1; index >= 0; index--) {
    const span = spans[index]!;
    const source = resolved.get(index);
    if (!source) {
      if (!/\s/.test(span.text)) {
        // Unwrap it: the word stays, the quotation marks that implied a source go.
        answer = answer.slice(0, span.outerStart) + span.text + answer.slice(span.outerEnd);
        continue;
      }
      return { ok: false, reason: "quote_not_in_corpus", detail: span.text.slice(0, 60) };
    }
    answer = answer.slice(0, span.start) + source.text + answer.slice(span.end);
  }
  return { ok: true, answer: answer.trim(), sources };
}
