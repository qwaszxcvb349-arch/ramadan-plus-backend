import { Hono } from "hono";
import type { App } from "../types";
import { ApiError, nowIso } from "../lib/http";

/**
 * The accounts a walk-through creates, so they can be found and deleted.
 *
 * These routes exist only when the worker holds TEST_ACCOUNT_SECRET. Without it they answer 404,
 * the same as a route that was never written: an admin surface that appears whenever someone
 * forgets a variable is worse than no admin surface.
 */
const admin = new Hono<App>();

/** Constant-time comparison, so a wrong key cannot be found one character at a time. */
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function adminKeyMatches(env: App["Bindings"], presented: string | undefined | null): boolean {
  const expected = env.TEST_ACCOUNT_SECRET;
  if (!expected || !presented) return false;
  return sameSecret(presented, expected);
}

admin.use("/admin/*", async (c, next) => {
  if (!c.env.TEST_ACCOUNT_SECRET) throw new ApiError("not_found", 404, "No such route.");
  if (!adminKeyMatches(c.env, c.req.header("x-admin-key"))) {
    throw new ApiError("forbidden", 403, "That key is not the one this server holds.");
  }
  await next();
});

admin.get("/admin/test-accounts", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT u.id, u.display_name, u.created_at, p.phone
       FROM users u LEFT JOIN phone_numbers p ON p.user_id = u.id
      WHERE u.test_account = 1
      ORDER BY u.created_at DESC
      LIMIT 200`,
  ).all<{ id: string; display_name: string; created_at: string; phone: string | null }>();
  return c.json({ count: rows.results.length, accounts: rows.results });
});

admin.delete("/admin/test-accounts/:id", async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB.prepare(`SELECT id, test_account FROM users WHERE id = ?`).bind(id).first<{
    id: string;
    test_account: number;
  }>();
  if (!row) throw new ApiError("not_found", 404, "No such account.");
  // Only a flagged account can be deleted this way. Everything else has an owner who would notice.
  if (row.test_account !== 1) {
    throw new ApiError("not_a_test_account", 400, "That account is not marked as a test account.");
  }
  // Dependent rows carry ON DELETE CASCADE, so the account row is the whole delete.
  await c.env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(id).run();
  return c.json({ deleted: true, id, at: nowIso() });
});

export default admin;
