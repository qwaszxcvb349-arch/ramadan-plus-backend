#!/usr/bin/env node
/**
 * Emits the SQL that loads the surah facts into grounding_surah.
 *
 *   node scripts/ingest-surahs.mjs > /tmp/surahs.sql
 *
 * The numbers come from corpus/quran/surah-meta.json, the same Tanzil metadata file the Quran text
 * was ingested from: the surah's number, its name, and its verse count. Nothing here is invented, and
 * nothing is scraped. The sentence built for each row states only those numbers.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SOURCE = "Tanzil Project";
const SOURCE_URL = "https://tanzil.net";
const NOTICE =
  "أرقام السور وآياتها: مشروع تنزيل (Tanzil Project) — tanzil.net — رخصة المشاع الإبداعي نَسب المُصنَّف 3.0.";

const normalize = (text) =>
  text
    .replace(/[\u064B-\u0652\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[^\u0621-\u064A0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

const meta = JSON.parse(await readFile(path.join(ROOT, "corpus", "quran", "surah-meta.json"), "utf8"));
const longest = meta.reduce((a, b) => (b.ayas > a.ayas ? b : a));
const minAyas = Math.min(...meta.map((s) => s.ayas));
// Three surahs share the shortest length, so the fact names all of them instead of picking one and
// being wrong by omission.
const shortest = meta.filter((s) => s.ayas === minAyas);
const total = meta.reduce((sum, s) => sum + s.ayas, 0);
/** Arabic counts 3-10 with a plural and everything else with a singular. */
const ayahWord = (n) => (n >= 3 && n <= 10 ? "آيات" : "آية");

const rows = meta.map((surah) => {
  const parts = [
    `سورة ${surah.name_ar} هي السورة رقم ${surah.index} في ترتيب المصحف، وعدد آياتها ${surah.ayas} ${ayahWord(surah.ayas)}.`,
  ];
  if (surah.index === longest.index) {
    parts.push(`وهي أطول سور القرآن الكريم عددًا للآيات، وعدد آيات القرآن كله ${total} آية في ${meta.length} سورة.`);
  }
  if (surah.ayas === minAyas) {
    parts.push(
      `وهي من أقصر سور القرآن الكريم عددًا للآيات: ${shortest.map((s) => `سورة ${s.name_ar}`).join(" و")}، لكل منها ${minAyas} آيات.`,
    );
  }
  const text = parts.join(" ");
  return `(${quote(`s:${surah.index}`)}, ${surah.index}, ${quote(surah.name_ar)}, ${surah.ayas}, '', ${quote(text)}, ${quote(normalize(`${text} ${surah.name_en ?? ""}`))}, ${quote(SOURCE)}, ${quote(SOURCE_URL)}, ${quote(NOTICE)})`;
});

console.log(
  `INSERT OR REPLACE INTO grounding_surah (id, surah, name_ar, ayas, place, text, search_text, source, source_url, notice) VALUES\n${rows.join(",\n")};`,
);
console.log(
  `INSERT OR REPLACE INTO grounding_search (doc, kind, body) SELECT id, 'surah', search_text FROM grounding_surah;`,
);
console.error(`prepared ${rows.length} surah facts; longest ${longest.name_ar} (${longest.ayas}), shortest ${shortest.map((s) => s.name_ar).join("/")} (${minAyas}), total ${total}`);
