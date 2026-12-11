-- One embedding per stored verse and hadith, from Workers AI bge-m3 (1,024 dimensions).
-- Stored as int8 with a per-vector scale: 1 KB a row instead of 4 KB, and the ranking is the
-- same for our purpose. Written once by scripts/embed-corpus.mjs; the text itself still lives in
-- grounding_quran / grounding_hadith and is what the server copies into an answer.
CREATE TABLE IF NOT EXISTS grounding_vectors (
  id    TEXT PRIMARY KEY,
  kind  TEXT NOT NULL,
  model TEXT NOT NULL,
  dims  INTEGER NOT NULL,
  scale REAL NOT NULL,
  vec   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_grounding_vectors_kind ON grounding_vectors(kind);
