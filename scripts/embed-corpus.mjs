#!/usr/bin/env node
/**
 * Embeds the grounding corpus with Workers AI bge-m3 and stores the vectors in D1.
 *
 *   CLOUDFLARE_API_TOKEN=... node scripts/embed-corpus.mjs [--limit 20] [--dry-run] [--skip-existing]
 *
 * --skip-existing drops the documents that already have a vector, so a run that hits the shell's
 * time limit can be continued with the same command without paying to embed anything twice.
 *
 * Workers AI on the free plan allows 10,000 Neurons a day and fails rather than billing when that
 * runs out, so this can never cost money; it can only stop working until midnight UTC. bge-m3
 * costs 1,075 Neurons per million input tokens.
 *
 * Vectors are int8 with a per-vector scale: a kilobyte a row instead of four, which keeps both the
 * table and the per-question read small. The text itself stays in grounding_quran and
 * grounding_hadith and is still what the server copies into an answer.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { d1Query, d1Scalar, insertRows, sqlNumber, sqlString } from "./d1-http.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const MODEL = "@cf/baai/bge-m3";
const DIMS = 1024;
const BATCH = 32;
// bge-m3 takes at most 60,000 tokens per request and the service pads every text in a request to
// the longest one, so the cost of a batch is roughly its document count times its longest document
// (about 0.85 tokens a character for Arabic). A fixed count of documents blew past the ceiling on
// long hadith; batches are cut so that count x longest stays under this.
const BATCH_PADDED_CHARS = 40000;
// bge-m3 also refuses a single sequence over 8,192 tokens, about 9,500 characters of Arabic, so a
// long hadith is embedded in parts and the parts averaged back into one vector.
const MAX_UNIT_CHARS = 7000;

function config() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");
  return {
    token,
    account: process.env.CLOUDFLARE_ACCOUNT_ID ?? "ae236b405c985104507afdd1bf593563",
  };
}

async function loadDocs() {
  const docs = [];
  const raw = await readFile(path.join(ROOT, "corpus", "quran", "tanzil-uthmani-v1.1.txt"), "utf8");
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const first = line.indexOf("|");
    const second = line.indexOf("|", first + 1);
    docs.push({ id: `q:${line.slice(0, first)}:${line.slice(first + 1, second)}`, kind: "quran", text: line.slice(second + 1) });
  }
  const hadithRaw = await readFile(path.join(ROOT, "corpus", "hadith", "hadeeth-enc-ar.jsonl"), "utf8");
  for (const line of hadithRaw.split("\n")) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    docs.push({ id: record.id, kind: "hadith", text: `${record.title}. ${record.text}` });
  }
  return docs;
}

function splitText(text) {
  if (text.length <= MAX_UNIT_CHARS) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > MAX_UNIT_CHARS) {
    let cut = rest.lastIndexOf(" ", MAX_UNIT_CHARS);
    if (cut < MAX_UNIT_CHARS / 2) cut = MAX_UNIT_CHARS;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

function quantize(vector) {
  let max = 0;
  for (const value of vector) max = Math.max(max, Math.abs(value));
  const scale = max > 0 ? max / 127 : 1;
  const bytes = new Uint8Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    bytes[i] = Math.max(-127, Math.min(127, Math.round(vector[i] / scale))) & 0xff;
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { scale, base64: Buffer.from(binary, "binary").toString("base64") };
}

async function embedBatch(texts, { token, account }) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${MODEL}`;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: texts }),
    });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.success !== false && Array.isArray(body?.result?.data)) return body.result.data;
    lastError = new Error(`embedding call failed (${res.status}): ${JSON.stringify(body?.errors ?? body).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  throw lastError;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const limitArg = process.argv.indexOf("--limit");
  const limit = limitArg > 0 ? Number(process.argv[limitArg + 1]) : Infinity;
  const { token, account } = config();

  let docs = await loadDocs();
  if (process.argv.includes("--skip-existing")) {
    const have = new Set(
      (await d1Query("SELECT id FROM grounding_vectors")).map((row) => row.id),
    );
    const before = docs.length;
    docs = docs.filter((doc) => !have.has(doc.id));
    console.log(`skipping ${before - docs.length} documents that already have a vector`);
  }
  docs = docs.slice(0, limit);
  const characters = docs.reduce((sum, doc) => sum + doc.text.length, 0);
  console.log(`documents: ${docs.length}, characters: ${characters}`);
  if (dryRun) {
    console.log("dry run: nothing embedded");
    return;
  }

  const existing = await d1Scalar("SELECT count(*) AS n FROM grounding_vectors");
  console.log(`vectors already stored: ${existing}`);

  const units = [];
  for (const doc of docs) {
    const parts = splitText(doc.text);
    parts.forEach((text, index) => units.push({ id: doc.id, kind: doc.kind, text, index, parts: parts.length }));
  }

  let done = 0;
  let failures = 0;
  const started = Date.now();
  const pending = new Map();
  let start = 0;
  while (start < units.length) {
    const batch = [];
    let longest = 0;
    while (start + batch.length < units.length && batch.length < BATCH) {
      const next = units[start + batch.length];
      const width = Math.max(longest, next.text.length);
      if (batch.length > 0 && (batch.length + 1) * width > BATCH_PADDED_CHARS) break;
      longest = width;
      batch.push(next);
    }
    start += batch.length;
    let vectors;
    try {
      vectors = await embedBatch(batch.map((unit) => unit.text), { token, account });
    } catch (error) {
      failures += batch.length;
      console.error(`\nbatch at ${start - batch.length} failed: ${String(error.message).slice(0, 200)}`);
      // A spent Neuron allowance is fatal for the run, not something to retry.
      if (String(error.message).includes("4006") || String(error.message).toLowerCase().includes("neuron")) break;
      continue;
    }
    if (vectors.length !== batch.length) {
      failures += batch.length;
      console.error(`batch at ${start - batch.length}: expected ${batch.length} vectors, got ${vectors.length}`);
      continue;
    }
    const ready = [];
    batch.forEach((unit, index) => {
      const vector = vectors[index];
      if (!Array.isArray(vector) || vector.length !== DIMS) throw new Error(`bad vector for ${unit.id}`);
      const entry = pending.get(unit.id) ?? { kind: unit.kind, sum: new Float32Array(DIMS), count: 0, parts: unit.parts };
      for (let i = 0; i < DIMS; i++) entry.sum[i] += vector[i];
      entry.count += 1;
      pending.set(unit.id, entry);
      if (entry.count === entry.parts) {
        ready.push([unit.id, entry]);
        pending.delete(unit.id);
      }
    });
    if (ready.length === 0) continue;
    const rows = ready.map(([id, entry]) => {
      const mean = new Float32Array(DIMS);
      for (let i = 0; i < DIMS; i++) mean[i] = entry.sum[i] / entry.count;
      const { scale, base64 } = quantize(mean);
      return [sqlString(id), sqlString(entry.kind), sqlString(MODEL), sqlNumber(DIMS), sqlNumber(scale), sqlString(base64)];
    });
    await insertRows("grounding_vectors", ["id", "kind", "model", "dims", "scale", "vec"], rows, { chunkBytes: 40000 });
    done += rows.length;
    process.stdout.write(`\r  embedded ${done}/${docs.length}`);
  }
  process.stdout.write("\n");

  const counts = await d1Query("SELECT kind, count(*) AS n FROM grounding_vectors GROUP BY kind");
  console.log(`stored: ${JSON.stringify(counts)}`);
  console.log(`failed: ${failures}`);
  console.log(`took ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (failures) process.exitCode = 1;
}

if (process.argv[1] && process.argv[1].endsWith("embed-corpus.mjs")) {
  await main();
}
