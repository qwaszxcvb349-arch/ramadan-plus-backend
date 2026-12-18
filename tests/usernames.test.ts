import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

describe("the one username an account owns", () => {
  it("is free until somebody takes it, and the answer says only yes or no", async () => {
    const free = await api("/usernames/salim_9/available");
    expect(free.status).toBe(200);
    expect(free.body).toEqual({ username: "salim_9", available: true, reason: null });

    const user = await newUser("سالم");
    const set = await api("/me", { method: "PATCH", token: user.token, body: { username: "Salim_9" } });
    expect(set.status).toBe(200);
    // Stored lowercase, so the uniqueness rule does not depend on how somebody typed it.
    expect(set.body.username).toBe("salim_9");

    const now = await api("/usernames/SALIM_9/available");
    expect(now.body.available).toBe(false);
    expect(now.body.reason).toBe("taken");
    // Nothing about who holds it: no id, no display name.
    expect(Object.keys(now.body).sort()).toEqual(["available", "reason", "username"]);
  });

  it("refuses a second claim with 409 and an Arabic sentence", async () => {
    const first = await newUser("أول");
    const second = await newUser("تاني");
    expect((await api("/me", { method: "PATCH", token: first.token, body: { username: "ahmed_q" } })).status).toBe(200);

    const clash = await api("/me", { method: "PATCH", token: second.token, body: { username: "AHMED_Q" } });
    expect(clash.status).toBe(409);
    expect(clash.body.error.reason).toBe("taken");
    expect(clash.body.error.message).toMatch(/[\u0600-\u06FF]/);
    // The name did not change for the person who lost.
    const me = await api("/me", { token: second.token });
    expect(me.body.username).toBeNull();
  });

  it("holds the rules: length, characters, reserved names, no digits only", async () => {
    // A fresh account per bad name: five changes a minute per account is a real limit, and hitting
    // it here would test the limiter instead of the rule.
    for (const bad of ["ab", "this_name_is_way_too_long", "has space", "UPPER!", "admin", "ramadan", "12345"]) {
      const user = await newUser("سالم");
      const res = await api("/me", { method: "PATCH", token: user.token, body: { username: bad } });
      expect(res.status, bad).toBe(400);
      expect(res.body.error.message, bad).toMatch(/[\u0600-\u06FF]/);
    }
    const user = await newUser("سالم");
    const good = await api("/me", { method: "PATCH", token: user.token, body: { username: "abd_ullah_7" } });
    expect(good.status).toBe(200);
    expect(good.body.username).toBe("abd_ullah_7");
  });

  it("still works through PUT /me/username, the older path", async () => {
    const user = await newUser("سالم");
    const set = await api("/me/username", { method: "PUT", token: user.token, body: { username: "salam_1" } });
    expect(set.status).toBe(200);
    expect(set.body.username).toBe("salam_1");
    const other = await newUser("آخر");
    const clash = await api("/me/username", { method: "PUT", token: other.token, body: { username: "salam_1" } });
    expect(clash.status).toBe(409);
  });

  it("shows the username in the places a person appears", async () => {
    const user = await newUser("سالم");
    await api("/me", { method: "PATCH", token: user.token, body: { username: "salem_22" } });
    const me = await api("/me", { token: user.token });
    expect(me.body.username).toBe("salem_22");
    const found = await api("/users/search?q=سالم", { token: user.token });
    expect(found.status).toBe(200);
    const row = found.body.items?.find((u: any) => u.id === user.id);
    if (row) expect(row.username).toBe("salem_22");
  });
});
