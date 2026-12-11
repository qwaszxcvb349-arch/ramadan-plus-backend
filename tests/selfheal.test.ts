import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

/**
 * The self-heal intake. The tests are written around the two things that could go wrong quietly:
 * a crash loop filling the table with duplicate rows, and the service endpoints answering a caller
 * that is not the developer agent.
 */

const SERVICE_TOKEN = "test-self-heal-token";

function report(overrides: Record<string, unknown> = {}) {
  return {
    fingerprint: "0123456789abcdef",
    exception_type: "java.lang.IllegalArgumentException",
    message: "no channel found for pkg com.ramadanplus, channelid=adhan",
    top_frame: "com.ramadanplus.prayer.AdhanNotifier.show",
    app_version: "0.1.0-scaffold",
    device: "OPPO CPH / API 34",
    occurred_at: "2026-12-11T10:00:00.000Z",
    ...overrides,
  };
}

function listEscalated(token = SERVICE_TOKEN, query = "") {
  return api(`/self-heal/incidents${query}`, { token });
}

describe("reporting an incident", () => {
  it("stores one row for a crash loop and counts the reports", async () => {
    const user = await newUser();
    const first = await api("/self-heal/incidents", { token: user.token, body: report() });
    expect(first.status).toBe(200);
    expect(first.body.status).toBe("open");
    expect(first.body.report_count).toBe(1);
    expect(first.body.fingerprint).toBe("0123456789abcdef");

    // The same bug, three more times, from a second phone: one row, four reports.
    const other = await newUser();
    for (let i = 0; i < 3; i += 1) {
      const again = await api("/self-heal/incidents", {
        token: other.token,
        body: report({ count: 1, occurred_at: "2026-12-11T11:00:00.000Z" }),
      });
      expect(again.status).toBe(200);
    }
    const listed = await listEscalated(SERVICE_TOKEN, "?status=all");
    const rows = (listed.body.items as any[]).filter((item) => item.fingerprint === "0123456789abcdef");
    expect(rows).toHaveLength(1);
    expect(rows[0].report_count).toBe(4);
  });

  it("refuses a report that is not signed in", async () => {
    const anonymous = await api("/self-heal/incidents", { body: report() });
    expect(anonymous.status).toBe(401);
  });

  it("refuses a fingerprint that is not the shape the app produces", async () => {
    const user = await newUser();
    const bad = await api("/self-heal/incidents", { token: user.token, body: report({ fingerprint: "ABC" }) });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("validation_failed");
  });

  it("truncates a long message instead of losing the report", async () => {
    const user = await newUser();
    const long = "x".repeat(1500);
    const stored = await api("/self-heal/incidents", {
      token: user.token,
      body: report({ fingerprint: "aaaaaaaaaaaaaaaa", message: long }),
    });
    expect(stored.status).toBe(200);
    expect(stored.body.message.length).toBe(300);
  });

  it("does not return who reported it", async () => {
    const user = await newUser();
    const stored = await api("/self-heal/incidents", { token: user.token, body: report({ fingerprint: "bbbbbbbbbbbbbbbb" }) });
    expect(JSON.stringify(stored.body)).not.toContain(user.id);
  });
});

describe("the developer agent's side", () => {
  it("needs the service token, and says so when it is missing or wrong", async () => {
    const none = await api("/self-heal/incidents");
    expect(none.status).toBe(401);
    const wrong = await api("/self-heal/incidents", { token: "not-the-token" });
    expect(wrong.status).toBe(401);
    // A user session is not a service token, even a valid one.
    const user = await newUser();
    const session = await api("/self-heal/incidents", { token: user.token });
    expect(session.status).toBe(401);
  });

  it("lists only escalated incidents by default", async () => {
    const user = await newUser();
    await api("/self-heal/incidents", { token: user.token, body: report({ fingerprint: "cccccccccccccccc", status: "open" }) });
    await api("/self-heal/incidents", {
      token: user.token,
      body: report({ fingerprint: "dddddddddddddddd", status: "escalated", note: "no playbook matches" }),
    });

    const escalated = await listEscalated();
    const fingerprints = (escalated.body.items as any[]).map((item) => item.fingerprint);
    expect(fingerprints).toContain("dddddddddddddddd");
    expect(fingerprints).not.toContain("cccccccccccccccc");
  });

  it("moves an incident to fixing with a pull request, and refuses a link that is not one", async () => {
    const user = await newUser();
    await api("/self-heal/incidents", { token: user.token, body: report({ fingerprint: "eeeeeeeeeeeeeeee", status: "escalated" }) });

    const notGitHub = await api("/self-heal/incidents/eeeeeeeeeeeeeeee/result", {
      token: SERVICE_TOKEN,
      body: { status: "fixing", pull_request_url: "https://example.com/not-a-pr" },
    });
    expect(notGitHub.status).toBe(400);

    const fixing = await api("/self-heal/incidents/eeeeeeeeeeeeeeee/result", {
      token: SERVICE_TOKEN,
      body: { status: "fixing", pull_request_url: "https://github.com/qwaszxcvb349-arch/ramadan-plus/pull/7" },
    });
    expect(fixing.status).toBe(200);
    expect(fixing.body.status).toBe("fixing");
    expect(fixing.body.pull_request_url).toContain("/pull/7");

    const fixed = await api("/self-heal/incidents/eeeeeeeeeeeeeeee/result", {
      token: SERVICE_TOKEN,
      body: { status: "fixed", note: "merged as dd5d18d" },
    });
    expect(fixed.body.status).toBe("fixed");
    expect(fixed.body.pull_request_url).toContain("/pull/7");
    expect(fixed.body.note).toBe("merged as dd5d18d");
  });

  it("reopens a fixed incident when the crash comes back", async () => {
    const user = await newUser();
    await api("/self-heal/incidents", { token: user.token, body: report({ fingerprint: "ffffffffffffffff", status: "escalated" }) });
    await api("/self-heal/incidents/ffffffffffffffff/result", { token: SERVICE_TOKEN, body: { status: "fixed" } });

    const recurrence = await api("/self-heal/incidents", { token: user.token, body: report({ fingerprint: "ffffffffffffffff" }) });
    expect(recurrence.body.status).toBe("open");
    expect(recurrence.body.report_count).toBe(2);
  });

  it("answers 404 for an incident nobody reported", async () => {
    const missing = await api("/self-heal/incidents/9999999999999999/result", {
      token: SERVICE_TOKEN,
      body: { status: "fixed" },
    });
    expect(missing.status).toBe(404);
  });
});
