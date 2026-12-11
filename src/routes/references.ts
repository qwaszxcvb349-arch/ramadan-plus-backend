import { Hono } from "hono";
import type { App } from "../types";
import { errors } from "../lib/http";
import { HADITH_NOTICE, QURAN_NOTICE, getGroundingSource, searchGrounding } from "../lib/grounding";

/**
 * Read-only access to the grounding corpus.
 *
 * This exists so the app can render a reference the person can check, and so a retrieval can be
 * inspected without a model in the loop. It never generates text: everything it returns is
 * copied out of the stored corpus.
 */
const references = new Hono<App>();

const MAX_QUERY = 300;

references.get("/references/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (q.length < 2) throw errors.validation({ q: "Ask for at least two characters." });
  if (q.length > MAX_QUERY) throw errors.validation({ q: `Keep the question under ${MAX_QUERY} characters.` });

  const kind = c.req.query("kind") ?? "all";
  if (!["all", "quran", "hadith"].includes(kind)) throw errors.validation({ kind: "kind must be all, quran or hadith." });

  const result = await searchGrounding(c.env, q);
  const quran = kind === "hadith" ? [] : result.quran;
  const hadith = kind === "quran" ? [] : result.hadith;

  return c.json({
    query: q,
    tokens: result.tokens,
    counts: { quran: quran.length, hadith: hadith.length },
    quran,
    hadith,
    notices: { quran: QURAN_NOTICE, hadith: HADITH_NOTICE },
  });
});

references.get("/references/:id", async (c) => {
  const source = await getGroundingSource(c.env, c.req.param("id"));
  if (!source) throw errors.notFound("No such reference.");
  return c.json(source);
});

export default references;
