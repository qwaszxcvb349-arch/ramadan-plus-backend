import { Hono } from "hono";
import type { App } from "../types";
import { errors } from "../lib/http";
import { enforceRateLimit } from "../lib/ratelimit";
import {
  type Credit,
  FIQH_NOTICE,
  HADITH_NOTICE,
  QURAN_NOTICE,
  getGroundingSource,
  searchGrounding,
} from "../lib/grounding";

/**
 * Read-only access to the grounding corpus.
 *
 * This exists so the app can render a reference the person can check, and so a retrieval can be
 * inspected without a model in the loop. It never generates text: everything it returns is
 * copied out of the stored corpus, and every row carries the credit its licence requires.
 *
 * Public on purpose: no user data, and the app may want it before anyone signs in. The per-IP
 * limit is there so a script cannot pull the whole corpus through the search endpoint; 120
 * requests a minute is far above what a person tapping through references produces.
 */
const references = new Hono<App>();

const MAX_QUERY = 300;
const PER_IP_PER_MINUTE = 120;

async function limitPerIp(c: any): Promise<void> {
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  await enforceRateLimit(c.env, "references-ip", ip, PER_IP_PER_MINUTE, 60);
}

function distinctCredits(rows: { credit: Credit }[]): Credit[] {
  const seen = new Map<string, Credit>();
  for (const row of rows) seen.set(`${row.credit.label}|${row.credit.url}`, row.credit);
  return [...seen.values()];
}

references.get("/references/search", async (c) => {
  await limitPerIp(c);
  const q = (c.req.query("q") ?? "").trim();
  if (q.length < 2) throw errors.validation({ q: "Ask for at least two characters." });
  if (q.length > MAX_QUERY) throw errors.validation({ q: `Keep the question under ${MAX_QUERY} characters.` });

  const kind = c.req.query("kind") ?? "all";
  if (!["all", "quran", "hadith", "surah", "fiqh"].includes(kind))
    throw errors.validation({ kind: "kind must be all, quran, hadith, surah or fiqh." });

  const result = await searchGrounding(c.env, q);
  // `kind` selects one list; the others come back empty. Surah facts are a third list because they
  // are a table of numbers, not verses, and a caller looking for one should not have to filter.
  const wantQuran = kind === "all" || kind === "quran";
  const wantHadith = kind === "all" || kind === "hadith";
  const wantSurah = kind === "all" || kind === "surah";
  const wantFiqh = kind === "all" || kind === "fiqh";
  const quran = wantQuran ? result.quran : [];
  const hadith = wantHadith ? result.hadith : [];
  const surah = wantSurah ? result.surah : [];
  const fiqh = wantFiqh ? result.fiqh : [];

  return c.json({
    query: q,
    tokens: result.tokens,
    counts: { quran: quran.length, hadith: hadith.length, surah: surah.length, fiqh: fiqh.length },
    quran,
    hadith,
    surah,
    fiqh,
    // The licence text for each kind, so a client can render the credit without reading every row.
    notices: {
      quran: QURAN_NOTICE,
      hadith: HADITH_NOTICE,
      surah: surah[0]?.notice ?? QURAN_NOTICE,
      fiqh: fiqh[0]?.notice ?? FIQH_NOTICE,
    },
    credits: distinctCredits([...quran, ...hadith, ...surah, ...fiqh]),
  });
});

references.get("/references/:id", async (c) => {
  await limitPerIp(c);
  const source = await getGroundingSource(c.env, c.req.param("id"));
  if (!source) throw errors.notFound("No such reference.");
  return c.json(source);
});

export default references;
