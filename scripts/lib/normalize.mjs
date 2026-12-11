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
 * word of a question gets its own search in src/lib/grounding.ts so a folded match still reaches
 * the model. A form shorter than three letters is never used, because short forms match
 * everything.
 */
const PREFIXES = ["وال", "بال", "كال", "فال", "ال", "و", "ف", "ب", "ك", "ل"];
const SUFFIXES = ["هما", "كما", "ها", "هم", "هن", "كم", "نا", "ات", "ان", "ون", "ين", "يه", "ية", "ه", "ة", "ي", "ك", "ا", "و", "ن", "ت"];
const WEAK = /[\u0627\u0648\u064A]/;
const HAMZA_CARRIERS = /[\u0621\u0624\u0626]/g;

/** One prefix and one suffix, never leaving fewer than three letters. */
export function lightStem(token) {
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
export function fold(stem) {
  let out = "";
  for (let i = 0; i < stem.length; i++) {
    const ch = stem[i];
    if (WEAK.test(ch) && i < stem.length - 1) continue;
    if (HAMZA_CARRIERS.test(ch)) continue;
    out += ch;
  }
  return out.length >= 3 ? out : stem;
}

/** Every form a word can be found by, with the weight a match on it earns. */
export function matchForms(token) {
  const forms = [];
  const seen = new Set();
  const add = (form, weight) => {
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

/** The forms to write into the index for one word. */
export function indexForms(token) {
  return matchForms(token).map((entry) => entry.form);
}

/**
 * The text that goes into the search index: the normalised text, then every folded form of every
 * word. Indexing the folds rather than folding the query alone is what keeps the two sides
 * identical: one function decides what a word looks like, for the corpus and for the question.
 */
export function indexText(input) {
  const normalised = normalizeArabic(input);
  const extras = [];
  for (const token of normalised.split(" ")) {
    if (token.length < 3) continue;
    for (const form of indexForms(token)) if (form !== token) extras.push(form);
  }
  const unique = [...new Set(extras)];
  return unique.length ? `${normalised} ${unique.join(" ")}` : normalised;
}
