#!/usr/bin/env node
/**
 * Applies one migration file to the real D1 database, statement by statement, and stops on the
 * first failure with that statement's own error.
 *
 *   CLOUDFLARE_API_TOKEN=... node scripts/apply-migration.mjs schema/migrations/0003_grounding.sql
 *
 * This is deliberately not a migration framework. The ordering rule that matters is in
 * docs/DEPLOYMENT.md: the migration is applied and verified before the code that needs it is
 * deployed.
 */
import { readFile } from "node:fs/promises";
import { d1Query } from "./d1-http.mjs";

/** Splits on semicolons at end of line; comments are dropped, string literals are respected. */
export function splitSql(sql) {
  const out = [];
  let current = "";
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (!inString && ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "'") {
      if (inString && sql[i + 1] === "'") {
        current += "''";
        i++;
        continue;
      }
      inString = !inString;
    }
    current += ch;
    if (!inString && ch === ";") {
      const statement = current.trim();
      if (statement && statement !== ";") out.push(statement);
      current = "";
    }
  }
  const tail = current.trim();
  if (tail) out.push(tail);
  return out;
}

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/apply-migration.mjs <file.sql>");
  process.exit(1);
}

const statements = splitSql(await readFile(file, "utf8"));
console.log(`${file}: ${statements.length} statements`);
let n = 0;
for (const statement of statements) {
  n++;
  await d1Query(statement);
  console.log(`  [${n}/${statements.length}] ok: ${statement.replace(/\s+/g, " ").slice(0, 90)}`);
}
console.log("done");
