/**
 * Arabic normalisation for corpus matching.
 *
 * Two copies exist on purpose: this one is used by the corpus ingest (a plain node script),
 * and src/lib/grounding.ts is the one the Worker runs. They must stay identical, because the
 * stored search_text is normalised by this file and the question is normalised by that one.
 * tests/grounding.test.ts compares them on a set of real strings and fails if they drift.
 */

/** Words that carry no retrieval signal in a religious question. */
export const STOPWORDS = new Set([
  "من", "في", "علي", "الي", "عن", "مع", "او", "ام", "ثم", "قد", "كل", "بعض", "بعد", "قبل",
  "بين", "عند", "اذا", "ان", "انه", "انها", "لا", "لم", "لن", "ما", "ماذا", "لماذا", "كيف",
  "متي", "اين", "هل", "هو", "هي", "هم", "هما", "نحن", "انا", "انت", "كان", "كانت", "يكون",
  "هذا", "هذه", "ذلك", "تلك", "التي", "الذي", "الذين", "يا", "قال", "يقول", "قيل", "ايضا",
  "لكن", "حتي", "فقط", "جدا", "شي", "شيء", "الامر", "حول", "خلال", "ضد", "وفق", "نفس",
]);

/** Strips what does not change meaning for matching: harakat, tatweel, alef/ya/ta variants. */
export function normalizeArabic(input) {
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

/** The search terms of a question: normalised, deduplicated, stopwords and short tokens gone. */
export function queryTokens(question, max = 12) {
  const seen = new Set();
  for (const token of normalizeArabic(question).split(" ")) {
    if (token.length < 3) continue;
    if (STOPWORDS.has(token)) continue;
    seen.add(token);
  }
  return [...seen].slice(0, max);
}

/**
 * A term and the same term without its definite article, so «الصلاة» finds «صلاة».
 * Only the article is removed: stripping single-letter prefixes would turn real words into
 * other real words.
 */
export function tokenAlternatives(token) {
  const out = [token];
  if (token.startsWith("ال") && token.length > 4) out.push(token.slice(2));
  return out;
}

/**
 * The text that goes into the search index: the normalised text, then the same text with each
 * word's definite article removed. Indexing both forms is what lets a question say «صيام» and
 * find «الصيام» without guessing at Arabic morphology.
 */
export function indexText(input) {
  const normalised = normalizeArabic(input);
  const stripped = normalised
    .split(" ")
    .map((token) => (token.startsWith("\u0627\u0644") && token.length > 4 ? token.slice(2) : token))
    .join(" ");
  return normalised === stripped ? normalised : `${normalised} ${stripped}`;
}
