import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

const device = (name: string) => ({ device_id: name, platform: "android", device_name: name });

describe("the same person on two phones", () => {
  it("a guest account becomes reachable from a second phone without losing anything", async () => {
    const guest = await api("/auth/anonymous", { method: "POST", body: device("phone-a-1") });
    const tokenA = guest.body.tokens.access_token as string;
    const userId = guest.body.user.id as string;

    // Something worth keeping on the first phone.
    const day = await api("/daily/today", { token: tokenA });
    await api("/sync", {
      method: "POST",
      token: tokenA,
      body: { events: [{ kind: "daily_deed", date: day.body.date, deed_id: day.body.items[0].deed_id }] },
    });
    await api("/sync", { method: "POST", token: tokenA, body: { events: [{ kind: "quran_page", date: day.body.date, page: 12 }] } });

    const email = `two-phones-${Date.now()}@example.com`;
    const upgrade = await api("/auth/upgrade", {
      method: "POST",
      token: tokenA,
      body: { email, password: "CorrectHorse9!", display_name: "سالم" },
    });
    expect(upgrade.status).toBe(200);
    expect(upgrade.body.user.id).toBe(userId);
    expect(upgrade.body.user.account_type).toBe("email");
    expect(upgrade.body.recovery_code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);

    // The second phone has nothing in common with the first except the email and password.
    const login = await api("/auth/email/login", {
      method: "POST",
      body: { ...device("phone-b-1"), email, password: "CorrectHorse9!" },
    });
    expect(login.status).toBe(200);
    expect(login.body.user.id).toBe(userId);

    const tokenB = login.body.tokens.access_token as string;
    const readB = await api("/sync", { token: tokenB });
    expect(readB.body.identity.user_id).toBe(userId);
    expect(readB.body.points.balance).toBe(20);
    expect(readB.body.daily.items.find((i: any) => i.deed_id === day.body.items[0].deed_id).completed_at).not.toBeNull();

    // Two devices, one account: both are listed, and each can be signed out on its own.
    const devices = await api("/auth/devices", { token: tokenB });
    expect(devices.body.items.map((d: any) => d.name)).toEqual(expect.arrayContaining(["phone-a-1", "phone-b-1"]));
  });

  it("an offline phone's week merges without doubling anything", async () => {
    const account = await newUser("سالم");
    const day = await api("/daily/today", { token: account.token });
    const deed = day.body.items[0].deed_id as string;

    // Phone A is online and already has today's deed.
    await api("/sync", { method: "POST", token: account.token, body: { events: [{ kind: "daily_deed", date: day.body.date, deed_id: deed }] } });

    // Phone B was offline for a week: it pushes its own backlog, which overlaps with A's.
    const backlog = await api("/sync", {
      method: "POST",
      token: account.token,
      body: {
        events: [
          { client_id: "offline-1", kind: "daily_deed", date: day.body.date, deed_id: deed },
          { client_id: "offline-2", kind: "fajr_record", date: day.body.date },
          { client_id: "offline-3", kind: "quran_page", date: day.body.date, page: 5 },
        ],
      },
    });
    expect(backlog.status).toBe(200);
    // The deed A already had is a duplicate; the two things only B had are applied.
    expect(backlog.body.applied.find((a: any) => a.kind === "daily_deed").duplicate).toBe(true);
    expect(backlog.body.points_awarded).toBe(30);
    expect(backlog.body.balance).toBe(45);

    // Pushing the same backlog again changes nothing at all.
    const again = await api("/sync", {
      method: "POST",
      token: account.token,
      body: {
        events: [
          { client_id: "offline-1b", kind: "daily_deed", date: day.body.date, deed_id: deed },
          { client_id: "offline-2b", kind: "fajr_record", date: day.body.date },
          { client_id: "offline-3b", kind: "quran_page", date: day.body.date, page: 5 },
        ],
      },
    });
    expect(again.body.points_awarded).toBe(0);
    expect(again.body.balance).toBe(45);
  });

  it("refuses to put an email on an account that already signs in with one", async () => {
    const user = await api("/auth/email/register", {
      method: "POST",
      body: { ...device("reg-1"), email: `already-${Date.now()}@example.com`, password: "CorrectHorse9!", display_name: "سالم" },
    });
    const again = await api("/auth/upgrade", {
      method: "POST",
      token: user.body.tokens.access_token,
      body: { email: `other-${Date.now()}@example.com`, password: "CorrectHorse9!" },
    });
    expect(again.status).toBe(409);
  });

  it("will not give one account's email to another account", async () => {
    const email = `taken-${Date.now()}@example.com`;
    await api("/auth/email/register", {
      method: "POST",
      body: { ...device("reg-2"), email, password: "CorrectHorse9!", display_name: "أول" },
    });
    const guest = await api("/auth/anonymous", { method: "POST", body: device("guest-2") });
    const clash = await api("/auth/upgrade", {
      method: "POST",
      token: guest.body.tokens.access_token,
      body: { email, password: "CorrectHorse9!" },
    });
    expect(clash.status).toBe(409);
  });
});
