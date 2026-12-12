import { describe, expect, it } from "vitest";
import { api } from "./helpers";

const tag = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function register() {
  const t = tag();
  const email = `recover-${t}@example.com`;
  const res = await api("/auth/email/register", {
    body: { email, password: "first-password-1", display_name: "أحمد", device_id: `dev-${t}` },
  });
  return { email, res, token: res.body.tokens.access_token as string };
}

describe("password recovery without a mail provider", () => {
  it("shows a recovery code once at signup, in a readable shape", async () => {
    const { res } = await register();
    expect(res.status).toBe(201);
    expect(res.body.recovery_code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    // No I, L, O or U: a code read off a screen cannot be typed into another one.
    expect(res.body.recovery_code).not.toMatch(/[ILOU]/);
  });

  it("sets a new password with the code, signs the old sessions out, and issues a fresh code", async () => {
    const { email, res, token } = await register();
    const first = res.body.recovery_code as string;

    const recovered = await api("/auth/email/recover", {
      body: { email, recovery_code: first, password: "second-password-2" },
    });
    expect(recovered.status).toBe(200);
    expect(recovered.body.recovery_code).toBeTruthy();
    expect(recovered.body.recovery_code).not.toBe(first);

    // The old password is gone, the new one works.
    const old = await api("/auth/email/login", { body: { email, password: "first-password-1", device_id: `old-${tag()}` } });
    expect(old.status).toBe(401);
    const fresh = await api("/auth/email/login", { body: { email, password: "second-password-2", device_id: `new-${tag()}` } });
    expect(fresh.status).toBe(200);

    // The session from before the recovery no longer works...
    const stale = await api("/me", { token });
    expect(stale.status).toBe(401);
    // ...and the token the recovery itself handed back does work. This is the one that matters:
    // the cut-off is compared in whole seconds, so a recovery must not invalidate its own token.
    const current = await api("/me", { token: recovered.body.tokens.access_token });
    expect(current.status).toBe(200);
  });

  it("refuses the code a second time", async () => {
    const { email, res } = await register();
    const first = res.body.recovery_code as string;
    const once = await api("/auth/email/recover", { body: { email, recovery_code: first, password: "second-password-2" } });
    expect(once.status).toBe(200);
    const twice = await api("/auth/email/recover", { body: { email, recovery_code: first, password: "third-password-3" } });
    expect(twice.status).toBe(401);
    expect(twice.body.error.code).toBe("recovery_code_rejected");
  });

  it("answers a wrong code and an unknown email the same way", async () => {
    const { email } = await register();
    const wrong = await api("/auth/email/recover", {
      body: { email, recovery_code: "AAAA-BBBB-CCCC", password: "second-password-2" },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe("recovery_code_rejected");
    const nobody = await api("/auth/email/recover", {
      body: { email: "nobody-here@example.com", recovery_code: "AAAA-BBBB-CCCC", password: "second-password-2" },
    });
    expect(nobody.status).toBe(401);
    expect(nobody.body.error.code).toBe(wrong.body.error.code);
  });

  it("lets a signed-in account rotate its own code, and the old one stops working", async () => {
    const { email, res, token } = await register();
    const first = res.body.recovery_code as string;
    const rotated = await api("/auth/email/recovery-code", { method: "POST", token, body: {} });
    expect(rotated.status).toBe(200);
    expect(rotated.body.recovery_code).not.toBe(first);
    const withOld = await api("/auth/email/recover", { body: { email, recovery_code: first, password: "second-password-2" } });
    expect(withOld.status).toBe(401);
    const withNew = await api("/auth/email/recover", {
      body: { email, recovery_code: rotated.body.recovery_code, password: "second-password-2" },
    });
    expect(withNew.status).toBe(200);
  });

  it("tells a Google account it has no recovery code to rotate", async () => {
    const guest = await api("/auth/anonymous", { body: { device_id: `guest-${tag()}`, platform: "android" } });
    const rotated = await api("/auth/email/recovery-code", { method: "POST", token: guest.body.tokens.access_token, body: {} });
    expect(rotated.status).toBe(409);
  });
});
