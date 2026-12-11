#!/usr/bin/env node
/**
 * Shows what each retrieval stage would put in front of the model, for one question.
 *
 *   CLOUDFLARE_API_TOKEN=... node scripts/retrieval-probe.mjs "ما حكم صيام المريض في رمضان؟"
 *
 * The lexical ranking is the bm25 order over the index, which is what the assistant used before
 * the vector stage existed. The vector ranking is the same candidate pool reordered by the mix
 * weights below. Printing both, side by side, is how a weight gets tuned without deploying, and
 * how a lost source gets explained later: it was either never recalled or ranked out.
 */
import { d1Query } from "./d1-http.mjs";
import { matchForms, queryTokens } from "./lib/normalize.mjs";

const MODEL = "@cf/baai/bge-m3";
const DIMS = 1024;
const POOL = 40;
const LIMIT = 8;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID ?? "ae236b405c985104507afdd1bf593563";

function ftsQuery(tokens) {
  const terms = new Set();
  for (const token of tokens) for (const form of matchForms(token)) terms.add(form.form);
  return [...terms].map((term) => `"${term}"*`).join(" OR ");
}

function dequantize(base64, scale) {
  const binary = Buffer.from(base64, "base64").toString("binary");
  const vector = new Float32Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    const byte = binary.charCodeAt(i) & 0xff;
    vector[i] = (byte > 127 ? byte - 256 : byte) * scale;
  }
  return vector;
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

async function embed(text) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/${MODEL}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: [text] }),
  });
  const body = await res.json();
  if (!res.ok || !body?.result?.data?.[0]) throw new Error(`embedding failed (${res.status})`);
  return Float32Array.from(body.result.data[0]);
}

async function candidates(kind, match) {
  return d1Query(
    `SELECT doc, body FROM grounding_search WHERE grounding_search MATCH ? AND kind = ? ORDER BY bm25(grounding_search) LIMIT ?`,
    [match, kind, POOL],
  );
}

async function vectorsFor(ids) {
  const out = new Map();
  for (let start = 0; start < ids.length; start += 90) {
    const chunk = ids.slice(start, start + 90);
    const rows = await d1Query(
      `SELECT id, scale, vec FROM grounding_vectors WHERE id IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
    for (const row of rows) out.set(row.id, dequantize(row.vec, Number(row.scale)));
  }
  return out;
}

/** The mix the worker uses, with the weights passed in so a variant can be compared. */
function rank(rows, vectors, queryVector, tokens, { weight, lexicalPosition, guarantee }) {
  const scored = rows
    .map((row, index) => {
      const vector = vectors.get(row.doc);
      const similarity = vector ? (cosine(queryVector, vector) + 1) / 2 : 0;
      const matched = tokens.filter((token) => matchForms(token).some((form) => row.body.includes(form.form))).length;
      const coverage = tokens.length ? matched / tokens.length : 0;
      const position = rows.length > 1 ? 1 - index / (rows.length - 1) : 1;
      const lexical = lexicalPosition ? position : coverage;
      return { id: row.doc, matched, similarity, lexical, score: weight * similarity + (1 - weight) * lexical };
    })
    .sort((a, b) => b.score - a.score);
  const picked = scored.slice(0, LIMIT);
  if (guarantee > 0) {
    const keep = new Set(picked.map((entry) => entry.id));
    for (const row of rows.slice(0, guarantee)) {
      if (keep.has(row.doc)) continue;
      picked.pop();
      const entry = scored.find((item) => item.id === row.doc);
      if (entry) picked.push(entry);
      keep.add(row.doc);
    }
    picked.sort((a, b) => b.score - a.score);
  }
  return picked;
}

function show(label, picked) {
  console.log(`${label}: ${picked.map((entry) => entry.id).join(" ")}`);
}

async function main() {
  const question = process.argv.slice(2).join(" ");
  if (!question) throw new Error("pass a question");
  const tokens = queryTokens(question);
  const match = ftsQuery(tokens);
  console.log(`question: ${question}`);
  console.log(`tokens:   ${tokens.join(" ")}`);
  const queryVector = await embed(question);
  for (const kind of ["quran", "hadith"]) {
    const rows = await candidates(kind, match);
    const vectors = await vectorsFor(rows.map((row) => row.doc));
    console.log(`\n${kind}: ${rows.length} candidates`);
    show("  lexical (bm25)          ", rows.slice(0, LIMIT).map((row) => ({ id: row.doc })));
    show("  vector 0.8 + coverage   ", rank(rows, vectors, queryVector, tokens, { weight: 0.8, lexicalPosition: false, guarantee: 0 }));
    show("  vector 0.8 + position   ", rank(rows, vectors, queryVector, tokens, { weight: 0.8, lexicalPosition: true, guarantee: 0 }));
    show("  vector 0.6 + position   ", rank(rows, vectors, queryVector, tokens, { weight: 0.6, lexicalPosition: true, guarantee: 0 }));
    show("  vector 0.8 + top5 kept  ", rank(rows, vectors, queryVector, tokens, { weight: 0.8, lexicalPosition: true, guarantee: 5 }));
    show("  vector 0.6 + top5 kept  ", rank(rows, vectors, queryVector, tokens, { weight: 0.6, lexicalPosition: true, guarantee: 5 }));
  }
}

if (process.argv[1] && process.argv[1].endsWith("retrieval-probe.mjs")) {
  await main();
}
