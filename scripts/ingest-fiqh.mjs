#!/usr/bin/env node
/**
 * Emits the SQL that loads a fiqh work into grounding_fiqh.
 *
 *   node scripts/ingest-fiqh.mjs /tmp/fiqh
 *
 * The text is the OpenITI release file, copied into corpus/fiqh/ unchanged: mARkdown lines that
 * begin with "# ", headings marked "# | ", page markers we drop. Nothing is rewritten, nothing is
 * summarised, and the book's own chapter headings are carried onto every passage so a reader can see
 * where in the work a position is stated.
 *
 * Attribution is not optional here: the licence is CC BY-NC-SA 4.0, so every row carries the book,
 * the author, the school the work speaks for, and the notice that names OpenITI and KITAB.
 */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeArabic } from "./lib/normalize.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const FILE = path.join(ROOT, "corpus", "fiqh", "bidayat-al-mujtahid.txt");
const OUT = process.argv[2] ?? "/tmp/fiqh";
const PER_FILE = 160;
/** Roughly one screen of text: long enough to hold a position and its reason, short enough to rank. */
const TARGET = 800;
const MAX = 1800;

const BOOK = "بداية المجتهد ونهاية المقتصد";
const AUTHOR = "ابن رشد الحفيد (أبو الوليد محمد بن أحمد بن رشد القرطبي)";
const DIED = 595;
const SCHOOL = "مقارن: يعرض مذاهب الفقهاء وأدلتهم";
const SOURCE = "OpenITI";
const SOURCE_URL = "https://openiti.org";
const NOTICE =
  "بداية المجتهد ونهاية المقتصد لابن رشد الحفيد (ت 595هـ) — من مجموعة OpenITI (openiti.org)، مشروع KITAB — رخصة المشاع الإبداعي نَسب المُصنَّف - غير تجاري - الترخيص بالمثل 4.0 (CC BY-NC-SA 4.0). النص منقول كما هو دون تغيير.";

const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

const raw = await readFile(FILE, "utf8");
const metaOf = (key) => raw.match(new RegExp(`#META# ${key}\\s+:: (.+)`))?.[1]?.trim() ?? "";

// The text's own line discipline: every content line starts with "# ". A heading is "# | ". A page
// marker is a line that starts with "PageV". Anything else is the file header and is skipped.
const passages = [];
let section = [];
let buf = [];
let len = 0;
const flush = () => {
  if (!buf.length) return;
  passages.push({ section: section.join(" / "), text: buf.join(" ") });
  buf = [];
  len = 0;
};

for (const rawLine of raw.split("\n")) {
  if (rawLine.startsWith("#META#") || rawLine.startsWith("######")) continue;
  // Two content markers, not one: "# " opens a paragraph and "~~" continues the previous line. The
  // continuation lines are two thirds of the file's text, so dropping them would ingest a mutilated
  // book - which is exactly what the first run of this script did.
  const line = rawLine.startsWith("# ")
    ? rawLine.slice(2).trim()
    : rawLine.startsWith("~~")
      ? rawLine.slice(2).trim()
      : "";
  if (!line) continue;
  if (line.startsWith("PageV")) continue;
  if (line.startsWith("| ")) {
    const heading = line.slice(2).trim();
    if (!heading) continue;
    // The book is organised كتاب / باب / فصل: a new كتاب starts a new path, anything below it hangs
    // off the last كتاب so a passage always says which book of the work it is in.
    if (/^كتاب|^الكتاب|^مقدمة|^خطبة/.test(heading)) section = [heading];
    else section = section.slice(0, 1).concat(heading);
    flush();
    continue;
  }
  const clean = line
    .replace(/@[A-Z]+@/g, " ")   // @QB@, @QURAN@, @HADITH@: the corpus's own inline tags
    .replace(/\bms\d+\b/g, " ")  // structural mile-stones, not text
    .replace(/\s*\^\s*/g, " ")    // verse-quote delimiters
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) continue;
  buf.push(clean);
  len += clean.length + 1;
  if (len >= TARGET) flush();
  else if (len >= MAX) flush();
}
flush();

const rows = passages.map((passage, index) => {
  const id = `f:${String(index + 1).padStart(5, "0")}`;
  const sectionText = passage.section || "بداية الكتاب";
  const search = normalizeArabic(`${passage.text} ${sectionText} ${BOOK} ${AUTHOR} ${SCHOOL}`);
  return `(${quote(id)}, ${quote(BOOK)}, ${quote(AUTHOR)}, ${DIED}, ${quote(SCHOOL)}, ${quote(sectionText)}, ${index + 1}, ${quote(passage.text)}, ${quote(search)}, ${quote(SOURCE)}, ${quote(SOURCE_URL)}, ${quote(NOTICE)})`;
});

await mkdir(OUT, { recursive: true });
let files = 0;
// D1 refuses a single statement over about 100 KB with SQLITE_TOOBIG, and a passage is 750
// characters, so the rows go in batches of 40: a batch is roughly 35 KB and the import runs.
const ROWS_PER_STATEMENT = 15;
for (let start = 0; start < rows.length; start += PER_FILE) {
  const chunk = rows.slice(start, start + PER_FILE);
  const name = path.join(OUT, `fiqh-${String(files).padStart(3, "0")}.sql`);
  const statements = [];
  for (let at = 0; at < chunk.length; at += ROWS_PER_STATEMENT) {
    statements.push(
      `INSERT OR REPLACE INTO grounding_fiqh (id, book, author, died, school, section, seq, text, search_text, source, source_url, notice) VALUES\n${chunk.slice(at, at + ROWS_PER_STATEMENT).join(",\n")};`,
    );
  }
  await writeFile(name, statements.join("\n") + "\n", "utf8");
  files += 1;
}
await writeFile(
  path.join(OUT, "fiqh-index.sql"),
  `INSERT OR REPLACE INTO grounding_search (doc, kind, body) SELECT id, 'fiqh', search_text FROM grounding_fiqh;\n`,
  "utf8",
);

await writeFile(path.join(OUT, "fiqh-passages.json"), JSON.stringify(passages.map((passage, index) => ({ id: `f:${String(index + 1).padStart(5, "0")}`, ...passage }))), "utf8");

const totalChars = passages.reduce((sum, p) => sum + p.text.length, 0);
console.error(
  JSON.stringify({
    file: path.relative(ROOT, FILE),
    book: metaOf("020.BookTITLE"),
    author: metaOf("010.AuthorNAME"),
    passages: passages.length,
    chunks: files,
    chars: totalChars,
    meanChars: Math.round(totalChars / passages.length),
    sections: new Set(passages.map((p) => p.section)).size,
  }),
);
