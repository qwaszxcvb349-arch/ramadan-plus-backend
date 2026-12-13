import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, newUser } from "./helpers";
import { decide, nextOccurrence, STALE_AFTER_MS } from "../src/domain/groupReminders";
import { fireDueGroupReminders } from "../src/routes/groups";

async function groupWithTwoMembers() {
  const owner = await newUser("مالك");
  const member = await newUser("عضو");
  const created = await api("/groups", { token: owner.token, body: { name: "مجموعة التذكير" } });
  const groupId = created.body.id as string;
  await befriend(owner, member);
  const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [member.id] } });
  await api(`/groups/invites/${invite.body.created[0]}/accept`, { method: "POST", token: member.token, body: {} });
  return { owner, member, groupId };
}

describe("when a reminder fires", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");
  it("fires a due one, skips a future one, and marks a stale one", () => {
    expect(decide({ scheduled_at: "2026-12-13T11:59:00.000Z", repeat_rule: "none", last_fired_at: null }, now)).toBe("fire");
    expect(decide({ scheduled_at: "2026-12-13T12:01:00.000Z", repeat_rule: "none", last_fired_at: null }, now)).toBe("skip");
    expect(
      decide(
        { scheduled_at: new Date(now.getTime() - STALE_AFTER_MS - 60_000).toISOString(), repeat_rule: "none", last_fired_at: null },
        now,
      ),
    ).toBe("stale");
    // Already fired for this occurrence.
    expect(
      decide({ scheduled_at: "2026-12-13T11:59:00.000Z", repeat_rule: "none", last_fired_at: "2026-12-13T11:59:30.000Z" }, now),
    ).toBe("skip");
  });

  it("keeps a daily reminder's clock time instead of drifting to when the cron ran", () => {
    const reminder = { scheduled_at: "2026-12-13T07:00:00.000Z", repeat_rule: "daily", last_fired_at: null };
    expect(nextOccurrence(reminder, new Date("2026-12-13T07:04:00.000Z"))).toBe("2026-12-14T07:00:00.000Z");
    // A cron that was down for three days catches up in one step, not three bursts.
    expect(nextOccurrence(reminder, new Date("2026-12-16T09:00:00.000Z"))).toBe("2026-12-17T07:00:00.000Z");
    expect(nextOccurrence({ ...reminder, repeat_rule: "none" }, new Date())).toBe(null);
  });
});

describe("delivering group reminders", () => {
  it("writes one notification per member, once, and does not deliver the same one twice", async () => {
    const { owner, member, groupId } = await groupWithTwoMembers();
    const dueAt = new Date(Date.now() - 60_000).toISOString();
    await api(`/groups/${groupId}/reminders`, {
      token: owner.token,
      body: { text: "الإفطار بعد عشر دقائق", scheduled_at: dueAt, repeat: "none" },
    });

    const first = await fireDueGroupReminders(env);
    expect(first.fired).toBeGreaterThanOrEqual(1);
    const rows = await env.DB.prepare(
      `SELECT user_id, title_ar, body_ar, data FROM notifications WHERE type = 'group_reminders' ORDER BY user_id`,
    ).all<any>();
    expect(rows.results.length).toBe(2);
    const userIds = rows.results.map((r) => r.user_id).sort();
    expect(userIds).toEqual([owner.id, member.id].sort());
    expect(rows.results[0].body_ar).toBe("الإفطار بعد عشر دقائق");
    expect(rows.results[0].title_ar).toBe("مجموعة التذكير");
    expect(JSON.parse(rows.results[0].data).group_id).toBe(groupId);

    // A second run in the same window sends nothing.
    const second = await fireDueGroupReminders(env);
    expect(second.fired).toBe(0);
    const again = await env.DB.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE type = 'group_reminders'`).first<{ n: number }>();
    expect(again?.n).toBe(2);
  });

  it("marks a reminder that was due while the cron was down instead of sending yesterday's", async () => {
    const { owner, groupId } = await groupWithTwoMembers();
    const longAgo = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
    const created = await api(`/groups/${groupId}/reminders`, {
      token: owner.token,
      body: { text: "تذكير قديم", scheduled_at: longAgo, repeat: "none" },
    });
    const result = await fireDueGroupReminders(env);
    expect(result.stale).toBeGreaterThanOrEqual(1);
    const rows = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM notifications WHERE type = 'group_reminders' AND data LIKE '%' || ? || '%'`,
    )
      .bind(created.body.id)
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
    const reminder = await env.DB.prepare(`SELECT last_fired_at FROM group_reminders WHERE id = ?`)
      .bind(created.body.id)
      .first<{ last_fired_at: string | null }>();
    expect(reminder?.last_fired_at).toBeTruthy();
  });

  it("moves a daily reminder to tomorrow at the same clock time", async () => {
    const { owner, groupId } = await groupWithTwoMembers();
    const dueAt = new Date(Date.now() - 60_000);
    const created = await api(`/groups/${groupId}/reminders`, {
      token: owner.token,
      body: { text: "كل يوم", scheduled_at: dueAt.toISOString(), repeat: "daily" },
    });
    await fireDueGroupReminders(env);
    const after = await env.DB.prepare(`SELECT scheduled_at, last_fired_at FROM group_reminders WHERE id = ?`)
      .bind(created.body.id)
      .first<{ scheduled_at: string; last_fired_at: string | null }>();
    expect(after?.last_fired_at).toBeTruthy();
    const next = new Date(after!.scheduled_at).getTime();
    expect(next).toBeGreaterThan(Date.now());
    // Same clock time, one day later.
    expect(new Date(next).toISOString().slice(11, 19)).toBe(dueAt.toISOString().slice(11, 19));
  });
});
