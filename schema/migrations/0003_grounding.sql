-- Grounding corpus for the assistant: the Quran text and the graded hadith it may cite.
-- Written once by scripts/ingest-corpus.mjs from corpus/, never by the model.
--
-- The `text` columns hold the source text byte for byte. They are copied into an answer by the
-- server, so what the app shows under a reference is what the source published, not a
-- paraphrase. `search_text` is a normalised copy used only for matching.

CREATE TABLE IF NOT EXISTS grounding_quran (
  id          TEXT PRIMARY KEY,          -- 'q:2:183'
  surah       INTEGER NOT NULL,
  ayah        INTEGER NOT NULL,
  surah_name  TEXT NOT NULL,
  text        TEXT NOT NULL,             -- verbatim Tanzil text, never edited
  search_text TEXT NOT NULL,             -- normalised for matching
  source      TEXT NOT NULL,
  source_url  TEXT NOT NULL,
  notice      TEXT NOT NULL,             -- the credit line the licence requires
  UNIQUE (surah, ayah)
);

CREATE TABLE IF NOT EXISTS grounding_hadith (
  id             TEXT PRIMARY KEY,       -- 'h:66142'
  hadeeth_enc_id TEXT NOT NULL,
  collection     TEXT NOT NULL,          -- صحيح البخاري ...
  number         TEXT NOT NULL,          -- the number inside that collection
  grade          TEXT NOT NULL,          -- صحيح / حسن, as the source gives it
  attribution    TEXT NOT NULL DEFAULT '',
  text           TEXT NOT NULL,          -- verbatim HadeethEnc text, never edited
  explanation    TEXT,                   -- the source's explanation, shown as theirs
  search_text    TEXT NOT NULL,
  reference      TEXT NOT NULL DEFAULT '', -- the source's full reference block
  source         TEXT NOT NULL,
  source_url     TEXT NOT NULL,
  notice         TEXT NOT NULL,
  UNIQUE (collection, number)
);

CREATE INDEX IF NOT EXISTS ix_grounding_hadith_collection ON grounding_hadith(collection, number);

-- One index over both corpora. Standalone (not external-content) so the ingest can rebuild it
-- with a plain DELETE + INSERT and there is no trigger to keep in sync.
CREATE VIRTUAL TABLE IF NOT EXISTS grounding_search USING fts5(
  doc  UNINDEXED,
  kind UNINDEXED,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
