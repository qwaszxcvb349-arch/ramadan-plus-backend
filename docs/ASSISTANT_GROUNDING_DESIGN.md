# Assistant grounding: design and sources

Status: proposal. Nothing here is built or deployed. This is the design B, plus the terms of
the sources it would use, so the choice can be made with the licences in hand.

## 1. What it has to guarantee

A Ramadan app that invents a hadith is worse than an app with no assistant, because people
believe it and act on it. So the guarantee is narrow and mechanical:

- Every religious claim in an answer carries a reference that the app can render under it.
- Quoted Quran and hadith text comes from a stored corpus, verbatim, never from the model.
- When the corpus has nothing relevant, the answer says so and stops.

None of that is achievable by putting "information" in a system prompt. It is a retrieval and
verification problem.

## 2. Sources, and what their terms actually say

### Quran text: Tanzil Project

Licence: Creative Commons Attribution 3.0, plus terms of use. Quoted from
https://tanzil.net/docs/text_license (read 2026-12-11):

> Permission is granted to copy and distribute verbatim copies of this text, but CHANGING IT
> IS NOT ALLOWED.
>
> This Quran text can be used in any website or application, provided that its source (Tanzil
> Project) is clearly indicated, and a link is made to tanzil.net to enable users to keep
> track of changes.
>
> This copyright notice shall be included in all verbatim copies of the text, and shall be
> reproduced appropriately in all files derived from or containing substantial portion of this
> text.

What that means for us: fine to store and serve the text. We must not modify it (no
re-diacritisation, no "simplification"), must name Tanzil and link tanzil.net wherever the text
appears, and must carry the copyright notice in the corpus and in the app's about screen.

### Hadith text with grading: HadeethEnc.com

API v1, no key, CORS open. Quoted from the project's API documentation
(https://documenter.getpostman.com/view/5211979/TVev3j7q, read 2026-12-11):

> Required: Preserve the integrity of the translated text without any modifications that alter
> its intended meaning, clearly credit HadeethEnc.com as the source, and do not display
> inappropriate ads alongside the content.

Each hadith record returns exactly what a reference needs: `hadeeth` (the Arabic text with its
attribution), `grade` (e.g. صحيح), `attribution` (e.g. متفق عليه), `reference` (e.g. صحيح مسلم
(1/545) (791)), and `explanation`. That is the collection and number we need for the sources
field, from the source itself rather than from a model's memory.

What that means for us: we may store and show the text with a visible "المصدر: HadeethEnc.com"
credit, must not alter it, and the app must not place ads next to it. We do not re-translate it.

### Tafsir: not in v1

The tempting options are scrapes. `spa5k/tafsir_api` is MIT as a repository, but MIT there
covers the code and service, not the rights in the tafsir texts it serves (Ibn Kathir and
others), so it does not settle the question. QuranEnc.com, the sibling of HadeethEnc, is
translations (78 languages) and does not carry an Arabic tafsir.

So v1 grounds on Quran text and hadith, which have clear terms, and leaves tafsir out. If a
specific tafsir is wanted later, the right move is to pick the work and read its publisher's
terms, not to take whichever endpoint serves it.

## 3. Corpus and retrieval

Two tables in D1, written by an ingest script that runs once and can be re-run:

```
grounding_quran(id, surah, ayah, text, source, source_url, notice)
grounding_hadith(id, text, grade, attribution, reference, explanation, source, source_url)
```

Retrieval is keyword based over SQLite full-text search, not embeddings: free, explainable, and
a bad hit is visible as a bad hit. FTS5 support in D1 is the one thing to confirm before
building; if it is unavailable, the fallback is a normalised-token table with trigram matching,
slower but sufficient at this corpus size.

Query path: normalise the question the same way the cache key does (diacritics, alef/ya/ta
variants), pull the top few ayat and hadith above a score floor, and pass them to the model as
numbered candidates. Nothing else is passed.

## 4. Answer contract

The model may only cite ids from the candidate list. Its reply is a small JSON object:

```
{ "answer": "...", "cites": ["q:2:183", "h:5907"], "insufficient": false }
```

The server then builds the response the app renders:

```
{ "answer": "...",
  "sources": [
    { "type": "quran", "surah": 2, "ayah": 183, "text": "<verbatim from corpus>", "source": "Tanzil Project", "url": "https://tanzil.net" },
    { "type": "hadith", "collection": "صحيح مسلم", "number": "791", "grade": "صحيح", "text": "<verbatim from corpus>", "source": "HadeethEnc.com", "url": "https://hadeethenc.com" }
  ],
  "confidence": "high" | "limited",
  "disclaimer_ar": "..." }
```

The source text in `sources` is copied from the corpus by the server, never from the model. That
is the whole point: the model chooses which verse or hadith is relevant, the server decides what
it says.

## 5. The guard

Before an answer is returned:

1. Every id in `cites` must exist in the corpus, or the answer is discarded.
2. If the answer text contains a quotation (`«...»` or a Quran-style span) it must match a
   corpus passage the answer cited, after normalisation, or the answer is discarded.
3. If `cites` is empty and `insufficient` is false, the answer is discarded.
4. A discarded answer is not shown and not cached. The person gets the decline message instead,
   and the event is logged with the question and the reason so the corpus gap is visible.

Test that must exist and fail loudly: feed the pipeline a model reply containing a fabricated
hadith with a plausible reference; the guard must refuse it and the API must return the decline
message. That test is the reason to build any of this.

## 6. Declining

Two states, both Arabic, both server-owned:

- Nothing retrieved above the floor: «مفيش عندي مصدر موثوق للسؤال ده. جرّب تسأل صيغة تانية، أو
  اسأل عالم.»
- Retrieved but the answer failed the guard: the same message. A person cannot tell, and should
  not, the difference between "we do not know" and "the model made something up".

## 7. Cost

Retrieval itself is free and local. The model prompt gets larger (a few ayat and hadith), so a
grounded answer costs more tokens than today's free-form one; the daily cap and the answer cache
already bound that. Cached grounded answers are safe to reuse because the corpus text travels
with them.

## 8. Rollout

1. Ingest script, corpus tables, licence notices stored with the text. No model involvement.
2. Retrieval endpoint behind the assistant, returning candidates only, proven with real questions.
3. The answer contract and the guard, with the fabricated-hadith test.
4. Attribution in the app: a source line under each answer, a licences screen naming Tanzil and
   HadeethEnc with their notices.

## 9. Open questions

- Tafsir: wanted now, or is Quran text plus hadith enough for the first version?
- Does he want the hadith explanation shown, or only the text and its reference?
- Any hadith collection he trusts more than HadeethEnc's selection, given its terms are the ones
  we can actually meet?
