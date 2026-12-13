-- Fiqh passages as a grounded source kind.
--
-- The assistant is asked «ما حكم كذا» and must answer with the positions that exist, each attributed
-- to the school that holds it. A verse cannot do that and a hadith cannot do that; the schools'
-- disagreements are in the fiqh books. بداية المجتهد لابن رشد is organised around exactly that -
-- where the schools differ - so it is the first work ingested.
--
-- `text` is the book's own words, copied, never rewritten. `book`, `author` and `school` are on every
-- row because the licence (CC BY-NC-SA 4.0) requires attribution wherever the text appears, and
-- because a position is meaningless without knowing who said it.
CREATE TABLE IF NOT EXISTS grounding_fiqh (
  id          TEXT PRIMARY KEY,          -- 'f:0001'
  book        TEXT NOT NULL,             -- بداية المجتهد ونهاية المقتصد
  author      TEXT NOT NULL,             -- ابن رشد الحفيد
  died        INTEGER,                   -- 595 AH, from the source's own metadata
  school      TEXT NOT NULL,             -- مقارن: the book reports the schools rather than holding one
  section     TEXT NOT NULL,             -- «كتاب الطهارة / باب الوضوء» as the book's own headings read
  seq         INTEGER NOT NULL,          -- reading order in the work
  text        TEXT NOT NULL,
  search_text TEXT NOT NULL,
  source      TEXT NOT NULL,             -- OpenITI
  source_url  TEXT NOT NULL,
  notice      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fiqh_seq ON grounding_fiqh(seq);
