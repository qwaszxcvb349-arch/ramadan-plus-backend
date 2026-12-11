#!/usr/bin/env node
/**
 * Downloads the grounding corpus and writes the files under corpus/.
 *
 * Two sources only, both because their terms allow what we need to do and because each one
 * carries a reference a person can check:
 *   - Quran text: Tanzil Project, CC BY 3.0. Served verbatim, never edited, credited with a
 *     link wherever it appears.
 *   - Hadith: HadeethEnc.com API v1. Arabic text, grade, attribution and the collection
 *     reference come from the source itself.
 *
 * What is dropped, and why:
 *   - Hadith not cited to a recognised collection (Bukhari, Muslim, the four sunan). A hadith
 *     shown in an app needs a reference a reader can go and look up.
 *   - Hadith graded weak, rejected, or with no grade at all. The default is to leave them out.
 *   - Tafsir. See docs/ASSISTANT_GROUNDING_DESIGN.md: the available options are scrapes whose
 *     terms do not cover the texts they serve.
 *
 *   node scripts/fetch-corpus.mjs            # uses corpus/.cache for the raw API responses
 *   node scripts/fetch-corpus.mjs --refresh  # re-downloads the Quran text too
 */
import { mkdir, writeFile, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const QURAN_DIR = path.join(ROOT, "corpus", "quran");
const HADITH_DIR = path.join(ROOT, "corpus", "hadith");
const CACHE = path.join(ROOT, "corpus", ".cache", "hadeethenc");

const TANZIL_TEXT_URL =
  "https://tanzil.net/pub/download/index.php?quranType=uthmani&outType=txt-2&agree=true";
const TANZIL_META_URL = "https://tanzil.net/res/text/metadata/quran-data.xml";
const HADEETH_BASE = "https://hadeethenc.com/api/v1";

const COLLECTIONS = [
  "صحيح البخاري",
  "صحيح مسلم",
  "سنن أبي داود",
  "سنن الترمذي",
  "سنن النسائي",
  "سنن ابن ماجه",
];
const WEAK = ["ضعيف", "منكر", "شاذ", "متروك", "موضوع", "واه"];

const UA = { "user-agent": "ramadan-plus-corpus/1.0 (+https://github.com/qwaszxcvb349-arch/ramadan-plus-backend)" };

async function fetchWithRetry(url, { as = "text", tries = 4 } = {}) {
  let lastError;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: UA });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
      return as === "json" ? await res.json() : await res.text();
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastError;
}

/** Every (collection, number) pair the source's reference block cites. */
export function parseReference(reference) {
  const pairs = [];
  for (const line of String(reference ?? "").split("\n")) {
    for (const segment of line.split(/[،؛]/)) {
      const cleaned = segment.replace(/^[\s\-–—]+/, "").trim();
      const collection = COLLECTIONS.find((name) => cleaned.startsWith(name));
      if (!collection) continue;
      const numbers = [...cleaned.matchAll(/\((\d+)\)/g)].map((m) => m[1]);
      if (!numbers.length) continue;
      pairs.push({ collection, number: numbers[numbers.length - 1] });
    }
  }
  return pairs;
}

/** Bukhari first, then Muslim, then the sunan: the strongest citation we can show. */
export function primaryReference(pairs) {
  for (const collection of COLLECTIONS) {
    const hit = pairs.find((p) => p.collection === collection);
    if (hit) return hit;
  }
  return null;
}

export function gradeAccepted(grade) {
  const value = String(grade ?? "").trim();
  if (!value) return false;
  if (WEAK.some((word) => value.includes(word))) return false;
  return value.startsWith("صحيح") || value.startsWith("حسن");
}

async function buildQuran(refresh) {
  await mkdir(QURAN_DIR, { recursive: true });
  const textPath = path.join(QURAN_DIR, "tanzil-uthmani-v1.1.txt");
  const metaPath = path.join(QURAN_DIR, "surah-meta.json");

  if (refresh || !existsSync(textPath)) {
    const text = await fetchWithRetry(TANZIL_TEXT_URL);
    await writeFile(textPath, text, "utf8");
    console.log(`quran: downloaded ${Buffer.byteLength(text)} bytes`);
  } else {
    console.log("quran: using the copy already in corpus/quran");
  }

  if (refresh || !existsSync(metaPath)) {
    const xml = await fetchWithRetry(TANZIL_META_URL);
    // The element carries name (Arabic), tname (transliterated) and ename (English); take name.
    const suras = [...xml.matchAll(/<sura\s+([^>]*?)\s*\/>/g)].map((m) => {
      const attrs = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
      return { index: Number(attrs.index), ayas: Number(attrs.ayas), name_ar: attrs.name, name_en: attrs.ename };
    });
    if (suras.length !== 114) throw new Error(`expected 114 suras in the metadata, got ${suras.length}`);
    await writeFile(metaPath, JSON.stringify(suras, null, 0) + "\n", "utf8");
    console.log(`quran: wrote ${suras.length} sura names`);
  }

  const raw = await readFile(textPath, "utf8");
  const suras = JSON.parse(await readFile(metaPath, "utf8"));
  const ayahs = parseQuranText(raw);
  verifyQuran(ayahs, suras);
  return { ayahs, suras, bytes: (await stat(textPath)).size };
}

/** Tanzil's txt-2 format: `sura|aya|text`, with the copyright block as `#` lines. */
export function parseQuranText(raw) {
  const ayahs = [];
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const first = line.indexOf("|");
    const second = line.indexOf("|", first + 1);
    if (first < 0 || second < 0) throw new Error(`unexpected line in the Quran text: ${line.slice(0, 40)}`);
    ayahs.push({
      surah: Number(line.slice(0, first)),
      ayah: Number(line.slice(first + 1, second)),
      text: line.slice(second + 1),
    });
  }
  return ayahs;
}

/** The text is served verbatim, so a wrong count is a corrupt download, not a detail. */
export function verifyQuran(ayahs, suras) {
  if (ayahs.length !== 6236) throw new Error(`expected 6236 ayat, got ${ayahs.length}`);
  for (const sura of suras) {
    const count = ayahs.filter((a) => a.surah === sura.index).length;
    if (count !== sura.ayas) throw new Error(`sura ${sura.index} has ${count} ayat, expected ${sura.ayas}`);
  }
  const joined = ayahs.map((a) => a.text).join("");
  if (/[\u0660-\u0669]/.test(joined)) throw new Error("the Quran text contains Arabic-Indic digits, which the text does not use");
}

async function buildHadith() {
  await mkdir(HADITH_DIR, { recursive: true });
  await mkdir(CACHE, { recursive: true });

  const roots = await fetchWithRetry(`${HADEETH_BASE}/categories/roots/?language=ar`, { as: "json" });
  const ids = new Set();
  for (const root of roots) {
    let page = 1;
    let lastPage = 1;
    do {
      const url = `${HADEETH_BASE}/hadeeths/list/?language=ar&category_id=${root.id}&page=${page}&per_page=100`;
      const body = await fetchWithRetry(url, { as: "json" });
      for (const item of body.data ?? []) ids.add(String(item.id));
      lastPage = Number(body.meta?.last_page ?? 1);
      page++;
    } while (page <= lastPage);
  }
  console.log(`hadith: ${ids.size} records listed`);

  const records = [];
  for (const id of ids) {
    const cachePath = path.join(CACHE, `${id}.json`);
    if (existsSync(cachePath)) {
      records.push(JSON.parse(await readFile(cachePath, "utf8")));
      continue;
    }
    const record = await fetchWithRetry(`${HADEETH_BASE}/hadeeths/one/?id=${id}&language=ar`, { as: "json" });
    await writeFile(cachePath, JSON.stringify(record), "utf8");
    records.push(record);
  }

  const kept = [];
  const seen = new Set();
  const dropped = { noReference: 0, weakGrade: 0, duplicate: 0 };
  for (const record of records) {
    const primary = primaryReference(parseReference(record.reference));
    if (!primary) {
      dropped.noReference++;
      continue;
    }
    if (!gradeAccepted(record.grade)) {
      dropped.weakGrade++;
      continue;
    }
    const key = `${primary.collection}#${primary.number}`;
    if (seen.has(key)) {
      dropped.duplicate++;
      continue;
    }
    seen.add(key);
    kept.push({
      id: `h:${record.id}`,
      hadeeth_enc_id: String(record.id),
      collection: primary.collection,
      number: primary.number,
      grade: String(record.grade).trim(),
      attribution: String(record.attribution ?? "").trim(),
      title: String(record.title ?? "").trim(),
      text: String(record.hadeeth ?? "").trim(),
      explanation: String(record.explanation ?? "").trim(),
      reference: String(record.reference ?? "").trim(),
      source: "HadeethEnc.com",
      source_url: "https://hadeethenc.com",
    });
  }
  kept.sort((a, b) => Number(a.hadeeth_enc_id) - Number(b.hadeeth_enc_id));

  const outPath = path.join(HADITH_DIR, "hadeeth-enc-ar.jsonl");
  await writeFile(outPath, kept.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const byCollection = {};
  for (const row of kept) byCollection[row.collection] = (byCollection[row.collection] ?? 0) + 1;
  console.log(`hadith: kept ${kept.length} of ${records.length}`);
  console.log(`hadith: dropped ${dropped.noReference} with no recognised collection, ${dropped.weakGrade} weak or ungraded, ${dropped.duplicate} duplicates`);
  for (const [collection, count] of Object.entries(byCollection)) console.log(`  ${collection}: ${count}`);
  return { kept: kept.length, total: records.length, dropped, byCollection };
}

async function main() {
  const refresh = process.argv.includes("--refresh");
  const quran = await buildQuran(refresh);
  const hadith = await buildHadith();

  const sources = `# Corpus sources

Generated by \`node scripts/fetch-corpus.mjs\` on ${new Date().toISOString().slice(0, 10)}.

## Quran text

- File: \`corpus/quran/tanzil-uthmani-v1.1.txt\` (${quran.ayahs.length} ayat, ${quran.bytes} bytes)
- Source: Tanzil Project, https://tanzil.net (downloaded from https://tanzil.net/download/)
- Licence: Creative Commons Attribution 3.0, plus the terms of use carried in the file's own
  copyright block. Verbatim copies only; the text must not be changed; Tanzil must be named and
  linked wherever the text appears.
- The file is stored exactly as downloaded, copyright block included. Nothing in this repository
  edits it, and \`scripts/fetch-corpus.mjs\` fails if the ayat count or the per-sura counts are wrong.

## Hadith

- File: \`corpus/hadith/hadeeth-enc-ar.jsonl\` (${hadith.kept} hadith of ${hadith.total} listed)
- Source: HadeethEnc.com API v1, https://hadeethenc.com
- Terms (https://documenter.getpostman.com/view/5211979/TVev3j7q): preserve the text without
  modification, credit HadeethEnc.com as the source, and do not display inappropriate ads
  alongside the content.
- Each row carries the source's own \`grade\`, \`attribution\`, \`reference\` and \`explanation\`.
  \`collection\` and \`number\` are read out of the source's reference block, not invented.
- Included: hadith cited to ${COLLECTIONS.join("، ")} and graded صحيح or حسن.
- Excluded: hadith with no recognised collection (${hadith.dropped.noReference}), hadith graded
  weak or with no grade (${hadith.dropped.weakGrade}), and duplicates already present under the
  same collection and number (${hadith.dropped.duplicate}).

${Object.entries(hadith.byCollection).map(([c, n]) => `  - ${c}: ${n}`).join("\n")}

## Not included: tafsir

Deliberately absent. The options that serve Arabic tafsir are scrapes whose terms do not cover
the texts they serve. See \`docs/ASSISTANT_GROUNDING_DESIGN.md\` section 2 before adding one.
`;
  await writeFile(path.join(ROOT, "corpus", "SOURCES.md"), sources, "utf8");
  console.log("wrote corpus/SOURCES.md");
}

if (process.argv[1] && process.argv[1].endsWith("fetch-corpus.mjs")) {
  await main();
}
