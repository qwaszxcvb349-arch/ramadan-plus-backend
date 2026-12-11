#!/usr/bin/env node
/**
 * A tiny D1 client over Cloudflare's HTTP API.
 *
 * It exists because the corpus is too big for one `wrangler d1 execute --file` call, and
 * because a failed statement should fail loudly with its own error instead of the tail of a
 * long wrangler log. The token is read from the environment and never printed.
 */
const DEFAULT_ACCOUNT = "ae236b405c985104507afdd1bf593563";
const DEFAULT_DATABASE = "ceb5402e-9dcf-47fb-be03-1c05d14b50ba";

export function d1Config() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set in the environment.");
  return {
    token,
    account: process.env.CLOUDFLARE_ACCOUNT_ID ?? DEFAULT_ACCOUNT,
    database: process.env.D1_DATABASE_ID ?? DEFAULT_DATABASE,
  };
}

/** One statement per call: D1's HTTP API rejects multiple statements in a single query. */
export async function d1Query(sql, params = []) {
  const { token, account, database } = d1Config();
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`;
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`D1 returned non-JSON (${res.status}): ${text.slice(0, 300)}`);
  }
  if (!res.ok || body.success === false) {
    const message = (body.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ") || text.slice(0, 300);
    throw new Error(`D1 error ${res.status} on: ${sql.slice(0, 120)}... -> ${message}`);
  }
  return body.result?.[0]?.results ?? [];
}

/** A single scalar out of the first row, for counts. */
export async function d1Scalar(sql, params = []) {
  const rows = await d1Query(sql, params);
  const row = rows[0];
  if (!row) return null;
  return row[Object.keys(row)[0]];
}

export function sqlString(value) {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function sqlNumber(value) {
  return Number.isFinite(Number(value)) ? String(Number(value)) : "NULL";
}

/**
 * Runs multi-row INSERTs in chunks that stay under D1's per-statement size limit.
 * Values are already-escaped SQL literals; this only decides where to cut.
 */
export async function insertRows(table, columns, rows, { chunkBytes = Number(process.env.CORPUS_CHUNK_BYTES ?? 35000), label = table, onProgress } = {}) {
  const head = `INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES `;
  let batch = [];
  let batchBytes = head.length;
  let sent = 0;

  const flush = async () => {
    if (!batch.length) return;
    await d1Query(head + batch.join(","));
    sent += batch.length;
    batch = [];
    batchBytes = head.length;
    if (onProgress) onProgress(sent);
  };

  for (const values of rows) {
    const tuple = `(${values.join(",")})`;
    if (batchBytes + tuple.length + 1 > chunkBytes) await flush();
    batch.push(tuple);
    batchBytes += tuple.length + 1;
  }
  await flush();
  return sent;
}
