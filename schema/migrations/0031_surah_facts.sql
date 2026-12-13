-- Surah facts as a grounded source kind.
--
-- «كم عدد آيات سورة البقرة؟» and «ما أطول سورة؟» are not answered by a verse or a hadith; they are
-- answered by the surah table itself. The numbers come from the Tanzil metadata file the Quran text
-- was already taken from, so the assistant can cite them instead of guessing or declining.
--
-- `text` is one factual sentence per surah, written from those numbers. It is a statement of fact
-- about the corpus, not scripture, and the payload says so with `type: "surah"`.
CREATE TABLE IF NOT EXISTS grounding_surah (
  id          TEXT PRIMARY KEY,          -- 's:2'
  surah       INTEGER NOT NULL UNIQUE,
  name_ar     TEXT NOT NULL,
  ayas        INTEGER NOT NULL,
  place       TEXT NOT NULL DEFAULT '',  -- مكية / مدنية, when the source gives it
  text        TEXT NOT NULL,
  search_text TEXT NOT NULL,
  source      TEXT NOT NULL,
  source_url  TEXT NOT NULL,
  notice      TEXT NOT NULL
);
