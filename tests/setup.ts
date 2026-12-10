import { env } from "cloudflare:test";
import { beforeAll } from "vitest";
import schema from "../schema/schema.sql?raw";
import seed from "../schema/seed.sql?raw";

/**
 * D1's exec() treats each line as a statement, which breaks CREATE TRIGGER bodies.
 * This splitter keeps a trigger together until its END; line.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let buffer: string[] = [];
  let inTrigger = false;
  for (const rawLine of sql.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("--")) continue;
    if (line.toUpperCase().startsWith("PRAGMA")) continue;
    buffer.push(line);
    const joined = buffer.join(" ");
    if (!inTrigger && line.toUpperCase().startsWith("CREATE TRIGGER")) inTrigger = true;
    if (inTrigger) {
      if (line.toUpperCase() === "END;") {
        statements.push(joined);
        buffer = [];
        inTrigger = false;
      }
      continue;
    }
    if (line.endsWith(";")) {
      statements.push(joined);
      buffer = [];
    }
  }
  if (buffer.length > 0) statements.push(buffer.join(" "));
  return statements;
}

beforeAll(async () => {
  for (const statement of splitStatements(schema)) {
    await env.DB.prepare(statement).run();
  }
  for (const statement of splitStatements(seed)) {
    await env.DB.prepare(statement).run();
  }
});
