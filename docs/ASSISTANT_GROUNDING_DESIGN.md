# Assistant grounding: design and sources

Status: built and deployed. The corpus is in D1, retrieval is live at
`GET /v1/references/search`, and `/v1/assistant/ask` answers from the corpus through the guard:
the model chooses which stored verse or hadith applies, the server copies the text, and an answer
that cannot be verified is replaced by a decline.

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

**Decided, 2026-12-11: no tafsir in v1.** The reason to keep it out is the reason the whole
design exists: the Quran text and the hadith are the two sources whose terms we can meet *and*
whose text carries a reference a person can go and check. A tafsir served from a scrape would be
the one part of an answer nobody could verify. Do not "fix" this by adding `spa5k/tafsir_api`
back: its MIT licence covers the repository, not the tafsir texts it serves.

## 3. Corpus and retrieval

Built as `schema/migrations/0003_grounding.sql`, written by `scripts/ingest-corpus.mjs` from the
files in `corpus/`:

```
grounding_quran(id, surah, ayah, surah_name, text, search_text, source, source_url, notice)
grounding_hadith(id, hadeeth_enc_id, collection, number, grade, attribution, text,
                 explanation, search_text, reference, source, source_url, notice)
grounding_search  -- one FTS5 index over both, doc + kind + body
```

`text` holds the source text byte for byte; `search_text` is a normalised copy used only for
matching. Ingested 2026-12-11: **6,236 ayat and 1,840 hadith**, 8,076 rows in the index.

FTS5 is available on D1 and now confirmed against the real database, not just locally. The
tokenizer is `unicode61 remove_diacritics 2`, but Arabic harakat are stripped before indexing by
our own normaliser, because SQLite's `remove_diacritics` only handles Latin. Each word is indexed
twice, with and without its definite article, so a question that says «صيام» finds «الصيام».

Query path: normalise the question (harakat, tatweel, alef/ya/ta variants, punctuation), drop
stopwords and one- and two-letter words, then ask the index for candidates. A candidate has to
match about half the question's terms (never fewer than one), which is a cost guard rather than a
verdict: the model still decides, and an empty result is a decline, never a licence to answer
from memory. Eight ayat and eight hadith go to the model. A grounded prompt is roughly 1,500
tokens.

Terms are weighted by how rare they are in the corpus, `log((N + 1) / (df + 0.5))`, with `df`
counted from the index itself for the prefix query that will actually run. Without that, a
question containing «حكم» pulled in every verse containing «حكمة», and the fasting verses ranked
below them. Measured on the deployed service with `ما حكم صيام المريض في رمضان`, the top eight
ayat are now 2:196, 2:185, 5:95, 2:183, 2:187, 48:17, 2:184, 24:61: the verses that answer the
question are in front of the model.

### Morphology: one word, many shapes

Arabic asks the same question in many shapes, and an index that only knows the exact word misses
most of them. Every word is therefore indexed in up to four forms, and every query word is tried
in the same four, strongest first:

| weight | form | example |
|---|---|---|
| 1.0 | the normalised word | «ناسي» |
| 0.9 | without its definite article | «الصيام» → «صيام» |
| 0.7 | light stem: one prefix and one suffix folded | «فصيام» → «صيام»، «ناسيًا» → «ناسي» |
| 0.15 | the stem with internal long vowels and hamza carriers dropped | «ناسي» → «نسي» |

The folds are written into the index by the same function the query goes through, so the two sides
cannot disagree about what a word looks like, and the original form stays searchable, so an exact
phrase still matches exactly. A form shorter than three letters is never used.

The folded form earns almost no score on purpose. It exists so a word can be *found*, and the
rarest word of a question gets its own search (its five best matches) plus a diversity rule (at
most two documents may share the same set of matched words), so a document that matches only one
specific word still reaches the model.

**What it fixed, measured.** «ناسيا» alone now retrieves صحيح البخاري 1933, the hadith that
answers a question about breaking the fast by forgetfulness, at position 4 of the hadith list;
before the stemmer that hadith was unreachable from that word.

**What it did not fix, measured.** The full question «ما حكم من أفطر ناسيًا في رمضان؟» still
declines. That hadith matches one word of four, while about ten others match two, so it sits 37th
of roughly 40 lexical matches. Four mechanisms were tried and measured against it (fold weight,
per-word coverage, rarest-word search, signature diversity); none reached it without being tuned
specifically to that sentence, which is the kind of tuning that makes a search engine worse
everywhere else. The honest options if that phrasing matters: widen the hadith window from eight
to twenty (a real token cost on the shared key), add embeddings (a provider decision), or accept
the decline.

**What it cost, measured.** On «ما حكم صيام المريض في رمضان؟» the top eight ayat changed from
2:196, 2:185, 5:95, 2:183, 2:187, 48:17, 2:184, 24:61 to 2:196, 2:185, 5:95, 4:92, 2:183, 48:17,
24:61, 8:49. 4:92 contains «فصيام» and 8:49 contains «مرض», both legitimately reached through the
folds, and both less relevant than 2:184 and 2:187 which they displaced. The answer still cites
2:183 and 2:185, so the person sees the right verses, but the tail of the list is noisier.

Known limitation, stated rather than hidden: ranking is still lexical, so a verse that shares the
right rare word can outrank the verse that means the right thing. Nothing here understands
meaning, which is why the model is asked to choose and why an empty or poor candidate list ends in
a decline rather than in prose from memory.

### Re-measuring when the corpus grows

Everything above was tuned against 6,236 ayat and 1,840 hadith, and it will drift when those
numbers change. When the corpus grows, re-run these and compare against the numbers in this
document, in this order:

1. **Retrieval shape**: `GET /v1/references/search` with a fixed set of questions, printing the
   ids and `matched` counts. Ten questions is enough: five about fasting, three about prayer, two
   with no answer in the corpus. Save the output before and after and diff it. A change in the
   top three is worth a look; a change in the tail is usually noise.
2. **The decline rate**: how often the assistant answers "no source" for questions the corpus
   should cover. It should fall as the corpus grows; if it rises, the floor or the limits are
   wrong for the new size.
3. **Rarity weighting**: the `log((N + 1) / (df + 0.5))` weights depend on N, which the Worker
   reads once per isolate from `count(*)` over both tables. That is deliberate: it follows the
   corpus. What does not follow is the three-letter minimum on folded forms and the
   at-most-two-per-signature diversity rule. If precision gets worse, tighten those first.
4. **The fabricated-hadith test** must keep passing at every step. If it ever fails, stop: that is
   the guarantee the whole design exists for.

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

The decline goes back as `200` with `status: "declined"`, never as an error status, and the app
renders it as an answer. The distinction the app must keep is decline (we have no source) versus
`503` (something is broken) versus `429` (too many requests). Only the last two are problems.

## 6a. Constraints on the client, and the field that carries the licence

**No advertising anywhere near scripture.** Not beside a hadith, not beside a verse, not on the
assistant answer, not on a references screen. HadeethEnc's terms require it, and an ad next to a
hadith is the fastest way for this app to look cheap. The app spec has no ads today, so this is a
constraint on anything added later: it has to be structurally impossible to place an ad slot in
those screens, not a rule somebody remembers.

**The credit is a field, not a footnote.** Every source object carries:

```json
"credit": { "required": true, "label": "Tanzil Project", "url": "https://tanzil.net", "notice": "..." }
```

and every answer and references response repeats the distinct ones in a top-level `credits`
array. There is no shape in which a verse or a hadith reaches the client without it, and the
contract check fails the build if one ever does. Rendering the text without `credit.label` and
`credit.url` is a licence violation, not a design choice.

**The text is not editable.** `text` arrives vocalised exactly as the source published it. The
client renders it as received; it does not strip diacritics, re-wrap, or paraphrase it in the same
block as the model's prose.

## 7. Cost

Retrieval itself is free and local. The model prompt gets larger (a few ayat and hadith), so a
grounded answer costs more tokens than today's free-form one; the daily cap and the answer cache
already bound that. Cached grounded answers are safe to reuse because the corpus text travels
with them.

## 8. Rollout

1. **Done.** Corpus, ingest, licence notices stored with the text, no model involved.
2. **Done.** `GET /v1/references/search` and `GET /v1/references/:id` return candidates and the
   stored text with their credit; proven against the deployed service.
3. **Done.** The answer contract and the guard are wired into `/assistant/ask`: retrieval, then
   the model, then the guard, then the server copies the source text. When retrieval finds
   nothing the model is never called at all, so a question we cannot answer costs nothing and
   cannot come back as prose from memory. The fabricated-hadith test is in the suite and the
   refusal is logged as `assistant_answer_refused`.
4. **Next.** Attribution in the app: a source line under each answer, a licences screen naming
   Tanzil and HadeethEnc with their notices.

## 9. Decisions taken (2026-12-11)

- **Tafsir:** out of v1, for the reason in section 2.
- **The explanation:** shown when the source provides one, under the verse or hadith and labelled
  as the source's explanation. Never as the answer, and never in the model's words.
- **Collections:** the recognised ones only, Bukhari, Muslim and the four sunan, and every hadith
  carries its grade to the screen. A hadith graded weak or left ungraded does not appear at all;
  the ingest drops it and prints how many it dropped (14 on the first run).

## 9b. The vector stage (2026-12-11)

The index matches words; a question asked in modern words can miss the verse that answers it. So
the corpus is embedded once with Workers AI `@cf/baai/bge-m3` (1,024 dimensions), stored in D1 as
int8 with a per-vector scale (1 KB a row), and used to reorder the lexical candidates.

**Measured, not estimated.** The one-time pass over 8,076 documents (6,236 ayat + 1,840 hadith)
cost 1,903,847 input tokens and **2,045.85 Neurons** in 223 requests (about 36 documents a request,
which is the batch size to copy for the next corpus), read from Cloudflare's own
analytics for the account: about a fifth of the 10,000 Neurons a day the free plan allows. The
first estimate was 750-970 Neurons, so the real number is 2.1x it. Two reasons: Arabic runs about
1.24 tokens a character through this API, because a request pads every text to the longest one, and
about five batches were embedded twice while the batching was tuned (bge-m3 caps a request at
60,000 tokens and a single text at 8,192).

**What a question costs.** Only the question is embedded; the generation runs on Groq and spends no
Cloudflare neurons. A typical question is about 0.07 Neurons, the 1,000-character maximum is 1.08,
so a thousand questions in an hour is about 65 Neurons, under 1% of a day. The rate limits (6 a
minute and 30 a day per person, 200 a day across the service) are far below anything that would
threaten the allowance.

**The mix between the two stages.** Both stages alone were measured against the named cases and
both failed:

- Meaning only (0.8 cosine + 0.2 word coverage over the lexical pool): the fasting question lost
  2:183 and gained 4:92, 66:1 and 8:49, verses that are close in meaning and wrong for the
  question.
- The index only, its first eight: «ما حكم من أفطر ناسيًا في رمضان؟» stopped grounding, because
  the hadith that answers it (Bukhari 1933, `h:4525`) ranks below the index's first eight: the
  question's words are generic and the hadith says «نسي».

What runs now, at twelve sources a side: the index's first eight picks per kind go to the model in
the index's order, and the remaining four slots belong to the meaning stage, filled by how close it
found each source. The split is deliberate: the index guarantees the verses a fiqh question is
about (2:183 among them), and the vector adds what the index missed, which is the hadith that
answers «أفطر ناسيًا» (Bukhari 1933, `h:4525`, the twelfth of twelve). Giving the fill slots a vote
on what the index already found was measured and dropped: at that setting `h:4525` fell out and the
question declined again. Constants: `LEXICAL_GUARANTEED` and `FILLED_BY_MIX` in `src/lib/grounding.ts`.

### The model's quotation never reaches the person

Whatever the model writes between «...» or ﴿...﴾ is replaced, in the answer the server builds,
with the resolved source's own text out of D1. The model writes prose and cites ids; every
character of scripture the person reads is the corpus's. Resolution, in order: a span found
verbatim in exactly one cited source uses that source; a span found in exactly one other *offered*
source is re-attributed to it (`assistant_cite_reattributed`); a span that is a source's text with
one or two words dropped or added is repaired to that source (`assistant_quote_repaired`); anything
else refuses the answer as `quote_not_in_corpus`. Only sources offered for that question are ever
searched, never the whole corpus, which is what keeps an invented hadith from finding a home: it
appears in none of them, so it still refuses. The cached answer key carries a `CACHE_VERSION`, and that is not
housekeeping: any change to the guard, the prompt or the source list changes what a correct answer
is, so a cache written under the old rules would keep serving answers the new rules would refuse,
invisibly, looking exactly like the fix had not worked. Bump it in `src/routes/assistant.ts` in the
same commit as the change that makes it necessary.

**When the embedding is unavailable** (no binding, a failed call, a spent allowance) retrieval
falls back to the lexical ranking unchanged and the assistant keeps answering. That is a test in
`tests/embeddings.test.ts`, not a hope: one test throws from the embedder, another deletes every
vector, and both expect the same lexical result.

**What to re-measure when the corpus grows:** the one-pass Neuron cost (rerun
`scripts/embed-corpus.mjs` and read `aiInferenceAdaptiveGroups` again), whether the vector table is
still read in one D1 call per question at the new size, and the two named cases plus the decline
case «كيف أتعلم البرمجة من الصفر؟» (which must keep declining). `scripts/retrieval-probe.mjs`
prints the lexical and vector rankings side by side for any question, so a weight can be checked
without deploying.

**The query log.** Every answer logs `assistant_retrieval` with the question, the ids the model was
shown, the status and the decline reason. A decline can then be read correctly later: retrieval
missed it, or the model refused a correct set.

## 10. Open questions

None blocking. If a specific tafsir is wanted later, pick the work and read its publisher's terms
first. A second hadith collection outside the six would need its own terms check.
