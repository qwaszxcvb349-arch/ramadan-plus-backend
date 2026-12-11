#!/usr/bin/env node
/**
 * Loads corpus/ into D1.
 *
 *   CLOUDFLARE_API_TOKEN=... node scripts/ingest-corpus.mjs --dry-run
 *   CLOUDFLARE_API_TOKEN=... node scripts/ingest-corpus.mjs
 *
 * The migration that creates the tables must be applied first:
 *   CLOUDFLARE_API_TOKEN=... node scripts/apply-migration.mjs schema/migrations/0003_grounding.sql
 *
 * Re-running is safe: every row is an INSERT OR REPLACE keyed by its own id, and the search
 * index is rebuilt from the same two files.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { d1Query, d1Scalar, insertRows, sqlNumber, sqlString } from "./d1-http.mjs";
import { indexText } from "./lib/normalize.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

export const QURAN_SOURCE = "Tanzil Project";
export const QURAN_SOURCE_URL = "https://tanzil.net";
export const QURAN_NOTICE =
  "النص القرآني: مشروع تنزيل (Tanzil Project) — tanzil.net — رخصة المشاع الإبداعي نَسب المُصنَّف 3.0. النص منقول كما هو دون تغيير.";
export const HADITH_SOURCE = "HadeethEnc.com";
export const HADITH_SOURCE_URL = "https://hadeethenc.com";
export const HADITH_NOTICE =
  "المصدر: HadeethEnc.com — hadeethenc.com — النص والدرجة والتخريج كما وردوا عندهم دون تغيير.";

async function loadQuran() {
  const raw = await readFile(path.join(ROOT, "corpus", "quran", "tanzil-uthmani-v1.1.txt"), "utf8");
  const meta = JSON.parse(await readFile(path.join(ROOT, "corpus", "quran", "surah-meta.json"), "utf8"));
  const names = new Map(meta.map((s) => [s.index, s.name_ar]));
  const rows = [];
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const first = line.indexOf("|");
    const second = line.indexOf("|", first + 1);
    const surah = Number(line.slice(0, first));
    const ayah = Number(line.slice(first + 1, second));
    const text = line.slice(second + 1);
    rows.push({
      id: `q:${surah}:${ayah}`,
      surah,
      ayah,
      surah_name: names.get(surah) ?? "",
      text,
      search_text: indexText(text),
    });
  }
  if (rows.length !== 6236) throw new Error(`expected 6236 ayat, got ${rows.length}`);
  return rows;
}

async function loadHadith() {
  const raw = await readFile(path.join(ROOT, "corpus", "hadith", "hadeeth-enc-ar.jsonl"), "utf8");
  const rows = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    rows.push({
      ...record,
      search_text: indexText(`${record.title} ${record.text}`),
    });
  }
  if (!rows.length) throw new Error("corpus/hadith/hadeeth-enc-ar.jsonl is empty; run scripts/fetch-corpus.mjs");
  return rows;
}

async function assertTables() {
  const found = await d1Query(
    `SELECT name FROM sqlite_master WHERE name IN ('grounding_quran','grounding_hadith','grounding_search')`,
  );
  const names = new Set(found.map((r) => r.name));
  const missing = ["grounding_quran", "grounding_hadith", "grounding_search"].filter((n) => !names.has(n));
  if (missing.length) {
    throw new Error(
      `missing tables: ${missing.join(", ")}. Apply schema/migrations/0003_grounding.sql first ` +
        `(node scripts/apply-migration.mjs schema/migrations/0003_grounding.sql).`,
    );
  }
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const quran = await loadQuran();
  const hadith = await loadHadith();
  console.log(`quran rows: ${quran.length}`);
  console.log(`hadith rows: ${hadith.length}`);
  if (dryRun) {
    console.log("dry run: nothing written");
    return;
  }

  await assertTables();

  console.log("clearing the search index");
  await d1Query("DELETE FROM grounding_search");

  await insertRows(
    "grounding_quran",
    ["id", "surah", "ayah", "surah_name", "text", "search_text", "source", "source_url", "notice"],
    quran.map((r) => [
      sqlString(r.id),
      sqlNumber(r.surah),
      sqlNumber(r.ayah),
      sqlString(r.surah_name),
      sqlString(r.text),
      sqlString(r.search_text),
      sqlString(QURAN_SOURCE),
      sqlString(QURAN_SOURCE_URL),
      sqlString(QURAN_NOTICE),
    ]),
    { label: "grounding_quran", onProgress: (n) => process.stdout.write(`\r  grounding_quran: ${n}`) },
  );
  process.stdout.write("\n");

  await insertRows(
    "grounding_hadith",
    [
      "id", "hadeeth_enc_id", "collection", "number", "grade", "attribution",
      "text", "explanation", "search_text", "reference", "source", "source_url", "notice",
    ],
    hadith.map((r) => [
      sqlString(r.id),
      sqlString(r.hadeeth_enc_id),
      sqlString(r.collection),
      sqlString(r.number),
      sqlString(r.grade),
      sqlString(r.attribution),
      sqlString(r.text),
      sqlString(r.explanation),
      sqlString(r.search_text),
      sqlString(r.reference),
      sqlString(HADITH_SOURCE),
      sqlString(HADITH_SOURCE_URL),
      sqlString(HADITH_NOTICE),
    ]),
    { label: "grounding_hadith", onProgress: (n) => process.stdout.write(`\r  grounding_hadith: ${n}`) },
  );
  process.stdout.write("\n");

  const searchRows = [
    ...quran.map((r) => [sqlString(r.id), sqlString("quran"), sqlString(r.search_text)]),
    ...hadith.map((r) => [sqlString(r.id), sqlString("hadith"), sqlString(r.search_text)]),
  ];
  await insertRows("grounding_search", ["doc", "kind", "body"], searchRows, {
    label: "grounding_search",
    onProgress: (n) => process.stdout.write(`\r  grounding_search: ${n}`),
  });
  process.stdout.write("\n");

  const counts = {
    quran: await d1Scalar("SELECT count(*) AS n FROM grounding_quran"),
    hadith: await d1Scalar("SELECT count(*) AS n FROM grounding_hadith"),
    search: await d1Scalar("SELECT count(*) AS n FROM grounding_search"),
  };
  console.log(`stored: ${JSON.stringify(counts)}`);

  // A retrieval from the database itself, so a broken index shows up here and not in the app.
  const probe = await d1Query(
    `SELECT doc, kind, bm25(grounding_search) AS score FROM grounding_search
      WHERE grounding_search MATCH ? ORDER BY score LIMIT 3`,
    ['"صيام"* OR "المريض"*'],
  );
  console.log(`probe (صيام/المريض): ${JSON.stringify(probe)}`);
}

if (process.argv[1] && process.argv[1].endsWith("ingest-corpus.mjs")) {
  await main();
}
