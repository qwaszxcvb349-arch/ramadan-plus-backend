import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";
import { adminKeyMatches } from "../src/routes/admin";

const KEY = "test-admin-key";

describe("the admin key is the only way in", () => {
  it("matches only the secret the worker holds", () => {
    expect(adminKeyMatches(env as any, KEY)).toBe(true);
    expect(adminKeyMatches(env as any, "not-the-key")).toBe(false);
    expect(adminKeyMatches(env as any, undefined)).toBe(false);
    // A worker with no secret configured has no admin surface at all, whatever is presented.
    expect(adminKeyMatches({ ...env, TEST_ACCOUNT_SECRET: undefined } as any, KEY)).toBe(false);
  });

  it("refuses a wrong key and serves the list with the right one", async () => {
    const wrong = await api("/admin/test-accounts", { headers: { "x-admin-key": "not-the-key" } });
    expect(wrong.status).toBe(403);
    const listed = await api("/admin/test-accounts", { headers: { "x-admin-key": KEY } });
    expect(listed.status).toBe(200);
    expect(Array.isArray(listed.body.accounts)).toBe(true);
  });
});

describe("a walk-through account is findable and deletable, and nothing else is", () => {
  it("lists the flagged account only, refuses the ordinary one, and deletes the flagged one", async () => {
    const marked = await newUser();
    const plain = await newUser();
    await env.DB.prepare(`UPDATE users SET test_account = 1 WHERE id = ?`).bind(marked.id).run();

    const listed = await api("/admin/test-accounts", { headers: { "x-admin-key": KEY } });
    const ids = listed.body.accounts.map((a: { id: string }) => a.id);
    expect(ids).toContain(marked.id);
    // A normal account is never in this list, so the route can never be used to delete a person.
    expect(ids).not.toContain(plain.id);

    const refused = await api(`/admin/test-accounts/${plain.id}`, { method: "DELETE", headers: { "x-admin-key": KEY } });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe("not_a_test_account");

    const gone = await api(`/admin/test-accounts/${marked.id}`, { method: "DELETE", headers: { "x-admin-key": KEY } });
    expect(gone.status).toBe(200);
    expect(gone.body.deleted).toBe(true);

    const after = await api("/admin/test-accounts", { headers: { "x-admin-key": KEY } });
    expect(after.body.accounts.map((a: { id: string }) => a.id)).not.toContain(marked.id);
    const me = await api("/me", { token: marked.token });
    expect(me.status).toBe(401);
  });
});
