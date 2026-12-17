import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { phoneSigninEnabled } from "../src/routes/phone-auth";
import { api, newUser } from "./helpers";

/**
 * The gate itself. The routes call this and refuse when it says no; the deployed worker is checked
 * with a real request (a 403 on /v1/auth/phone/start), because a binding cannot be changed from
 * inside a running test.
 */
describe("phone sign-in is closed unless the deployment opens it", () => {
  it("is closed when the variable is absent, empty, or anything but 'on'", () => {
    expect(phoneSigninEnabled({} as Env)).toBe(false);
    expect(phoneSigninEnabled({ PHONE_SIGNIN: "" } as Env)).toBe(false);
    expect(phoneSigninEnabled({ PHONE_SIGNIN: "off" } as Env)).toBe(false);
    expect(phoneSigninEnabled({ PHONE_SIGNIN: "true" } as Env)).toBe(false);
    expect(phoneSigninEnabled({ PHONE_SIGNIN: "on" } as Env)).toBe(true);
    expect(phoneSigninEnabled({ PHONE_SIGNIN: "ON" } as Env)).toBe(true);
  });

  it("leaves the device account path open, which is what the app runs on", async () => {
    const user = await newUser("جهاز");
    expect(user.token).toBeTruthy();
    const groups = await api("/groups", { token: user.token });
    expect(groups.status).toBe(200);
    // And a device account can do the thing the family screen needs: make a group and be found by code.
    const created = await api("/groups", { token: user.token, body: { name: "عيلة", visibility: "private" } });
    expect(created.status).toBe(201);
    expect(created.body.join_code).toMatch(/^[A-Z0-9]{6}$/);
  });
});
