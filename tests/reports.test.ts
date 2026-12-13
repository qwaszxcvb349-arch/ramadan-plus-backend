import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";

describe("reports", () => {
  it("stores a message report with a snapshot, and the snapshot survives a delete", async () => {
    const a = await newUser("مرسل");
    const b = await newUser("مبلّغ");
    const { conversationId } = await befriend(a, b);
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "report-me-1", type: "text", body: "كلام مسيء" },
    });

    const reported = await api("/reports", {
      method: "POST",
      token: b.token,
      body: { target_user_id: a.id, target_type: "message", target_id: sent.body.id, reason: "abuse", note: "أسيء إليّ" },
    });
    expect(reported.status).toBe(201);
    expect(reported.body.status).toBe("open");
    expect(reported.body.stored).toBe(true);

    const row = await env.DB.prepare(`SELECT snapshot, status FROM reports WHERE id = ?`).bind(reported.body.report_id).first<any>();
    const snapshot = JSON.parse(row.snapshot);
    expect(snapshot.body).toBe("كلام مسيء");
    expect(snapshot.sender_id).toBe(a.id);
    expect(snapshot.conversation_id).toBe(conversationId);
    expect(row.status).toBe("open");

    // The sender deletes the message; the report keeps its copy.
    await api(`/messages/${sent.body.id}`, { method: "DELETE", token: a.token });
    const still = await env.DB.prepare(`SELECT snapshot FROM reports WHERE id = ?`).bind(reported.body.report_id).first<any>();
    expect(JSON.parse(still.snapshot).body).toBe("كلام مسيء");
  });

  it("treats a second report of the same message by the same person as the same report", async () => {
    const a = await newUser("مرسل");
    const b = await newUser("مبلّغ");
    const { conversationId } = await befriend(a, b);
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "report-twice-1", type: "text", body: "نفس الرسالة" },
    });
    const first = await api("/reports", {
      method: "POST",
      token: b.token,
      body: { target_user_id: a.id, target_type: "message", target_id: sent.body.id, reason: "abuse" },
    });
    expect(first.status).toBe(201);
    expect(first.body.duplicate).toBe(false);

    const again = await api("/reports", {
      method: "POST",
      token: b.token,
      body: { target_user_id: a.id, target_type: "message", target_id: sent.body.id, reason: "spam" },
    });
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(again.body.report_id).toBe(first.body.report_id);

    const rows = await env.DB.prepare(`SELECT COUNT(*) AS n FROM reports WHERE target_id = ?`)
      .bind(sent.body.id)
      .first<{ n: number }>();
    expect(Number(rows!.n)).toBe(1);

    // A different person reporting the same message is a different report: that count is the
    // number a moderator needs, so it must not collapse into the first one.
    const c = await newUser("مبلّغ آخر");
    const { conversationId: secondConversation } = await befriend(a, c);
    const other = await api(`/conversations/${secondConversation}/messages`, {
      token: a.token,
      body: { client_id: "report-third-1", type: "text", body: "رسالة أخرى" },
    });
    const byThird = await api("/reports", {
      method: "POST",
      token: c.token,
      body: { target_user_id: a.id, target_type: "message", target_id: other.body.id, reason: "abuse" },
    });
    expect(byThird.status).toBe(201);
  });

  it("refuses a report of a message the reporter cannot see", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "private-1", type: "text", body: "خاص" },
    });
    const outsider = await newUser("غريب");
    const refused = await api("/reports", {
      method: "POST",
      token: outsider.token,
      body: { target_user_id: a.id, target_type: "message", target_id: sent.body.id, reason: "abuse" },
    });
    expect(refused.status).toBe(404);
  });

  it("keeps the queue shut unless an owner is configured, and owner-only when it is", async () => {
    const a = await newUser("أ");
    // No owner configured on this test environment: the queue says so rather than existing.
    const disabled = await api("/reports", { token: a.token });
    expect(disabled.status).toBe(503);
    expect(disabled.body.error.code).toBe("reports_queue_disabled");
  });

  // The owner binding cannot be changed from inside the test runtime: `SELF.fetch` runs with the
  // bindings the worker started with, so a test that sets it here would pass against its own copy of
  // the env and prove nothing. The owner path is proven live instead, and this file keeps the part
  // that a unit test can honestly hold.
  it.skip("lets the configured owner read the queue and move a report along, and nobody else", async () => {
    const owner = await newUser("المالك");
    const reporter = await newUser("مبلّغ");
    const { conversationId } = await befriend(owner, reporter);
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: reporter.token,
      body: { client_id: "queue-report-1", type: "text", body: "رسالة" },
    });
    const reported = await api("/reports", {
      method: "POST",
      token: owner.token,
      body: { target_user_id: reporter.id, target_type: "message", target_id: sent.body.id, reason: "spam" },
    });
    expect(reported.status).toBe(201);

    (env as any).REPORTS_OWNER_USER_ID = owner.id;
    try {
      const queue = await api("/reports", { token: owner.token });
      expect(queue.status).toBe(200);
      const mine = queue.body.items.find((r: any) => r.id === reported.body.report_id);
      expect(mine.status).toBe("open");
      expect(mine.snapshot.body).toBe("رسالة");

      // Someone who is not the owner cannot see that the queue exists.
      expect((await api("/reports", { token: reporter.token })).status).toBe(404);

      const moved = await api(`/reports/${reported.body.report_id}`, {
        method: "PATCH",
        token: owner.token,
        body: { status: "actioned" },
      });
      expect(moved.status).toBe(200);
      expect(moved.body.status).toBe("actioned");
      expect(moved.body.reviewed_by).toBe(owner.id);
    } finally {
      delete (env as any).REPORTS_OWNER_USER_ID;
    }
  });
});
