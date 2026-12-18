import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { api, newUser } from "./helpers";
import { SYSTEM_NOTICE } from "../src/lib/account";

beforeAll(async () => {
  // nothing global: every test makes its own users
});

afterEach(() => {
  // isolated storage per test in the workerd pool
});

async function befriend(a: Awaited<ReturnType<typeof newUser>>, b: Awaited<ReturnType<typeof newUser>>) {
  await api("/friends/requests", { token: a.token, body: { user_id: b.id } });
  const pending = await api("/friends/requests", { token: b.token });
  const request = (pending.body.items ?? pending.body.requests ?? []).find(
    (r: any) => (r.direction ?? "incoming") === "incoming",
  );
  await api(`/friends/requests/${request.id}/accept`, { token: b.token, method: "POST" });
}

async function directConversation(a: Awaited<ReturnType<typeof newUser>>, b: Awaited<ReturnType<typeof newUser>>) {
  const created = await api("/conversations/direct", { token: a.token, body: { user_id: b.id } });
  return created.body.id ?? created.body.conversation?.id;
}

async function send(token: string, conversationId: string, text: string) {
  return api(`/conversations/${conversationId}/messages`, {
    token,
    body: { client_id: `cid-${Math.random().toString(36).slice(2)}`, type: "text", body: text },
  });
}

describe("a friendship is one row for the pair", () => {
  it("lists each person in the other's friends, whichever id sorts first", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    await befriend(a, b);

    // friends holds the pair once, in id order (CHECK user_id < friend_id), so a read that only
    // looks at one column finds the friendship for one of the two people and not the other.
    const rows = await env.DB.prepare(`SELECT user_id, friend_id FROM friends`).all<{ user_id: string; friend_id: string }>();
    const pair = (rows.results ?? []).filter(
      (row) => (row.user_id === a.id && row.friend_id === b.id) || (row.user_id === b.id && row.friend_id === a.id),
    );
    expect(pair).toHaveLength(1);

    for (const [me, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const list = await api("/friends", { token: me.token });
      expect(list.status).toBe(200);
      expect(list.body.items.map((item: any) => item.id)).toContain(other.id);
      const profile = await api("/me", { token: me.token });
      expect(profile.body.counters.friends).toBe(1);
    }
  });
});

describe("deleting an account", () => {
  it("deletes the person, keeps the friend's thread and tombstones only their own words", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    await befriend(a, b);
    const conversationId = await directConversation(a, b);
    await send(a.token, conversationId, "السلام عليكم");
    await send(b.token, conversationId, "وعليكم السلام");

    const deleted = await api("/accounts/me", { token: a.token, method: "DELETE" });
    expect(deleted.status).toBe(204);

    // The person is gone and their token stops authenticating on the very next request.
    const after = await api("/me", { token: a.token });
    expect(after.status).toBe(401);

    // The friend keeps the conversation and their own message, and sees a tombstone where the
    // other side used to be, rather than their own reply to nothing.
    const history = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(history.status).toBe(200);
    const items = history.body.items ?? [];
    expect(items.some((m: any) => m.body === "وعليكم السلام")).toBe(true);
    const tombstone = items.find((m: any) => m.body === null || m.body === undefined || m.body === "");
    expect(tombstone).toBeTruthy();
    // A deleted sender is a UI state, not a person: no id, no name, no placeholder string. The app
    // draws its own Arabic label, so anything here would be dead weight or a lie.
    expect(tombstone.sender.deleted).toBe(true);
    expect(tombstone.sender.user_id).toBeNull();
    expect(tombstone.sender.display_name).toBeNull();
    expect(tombstone.sender.avatar_url).toBeNull();
  });

  it("is idempotent: a second call with the dead token is a clear 401, not a 500", async () => {
    const user = await newUser();
    expect((await api("/accounts/me", { token: user.token, method: "DELETE" })).status).toBe(204);
    const again = await api("/accounts/me", { token: user.token, method: "DELETE" });
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe("unauthorized");
  });

  it("hands a group to the earliest-joined member and tells the group", async () => {
    const owner = await newUser("صاحب الجروب");
    const member = await newUser("عضو");
    const created = await api("/groups", { token: owner.token, body: { name: "جروب رمضان" } });
    const groupId = created.body.id ?? created.body.group?.id;
    const code = created.body.join_code ?? created.body.group?.join_code;
    await api("/groups/join", { token: member.token, body: { join_code: code } });

    expect((await api("/accounts/me", { token: owner.token, method: "DELETE" })).status).toBe(204);

    const group = await api(`/groups/${groupId}`, { token: member.token });
    expect(group.status).toBe(200);
    expect(group.body.owner_id).toBe(member.id);
    expect(group.body.my_role).toBe("owner");

    // The members are told in the app, with the server's own words.
    const conversationId = group.body.conversation_id;
    const messages = await api(`/conversations/${conversationId}/messages`, { token: member.token });
    const notice = (messages.body.items ?? []).find((m: any) => m.body === SYSTEM_NOTICE);
    expect(notice).toBeTruthy();
    expect(notice.type).toBe("system");
  });

  it("hands a group over even when its conversation already has messages", async () => {
    // The handover notice takes its seq from the messages that are there. It used to take
    // `conversations.last_seq + 1`, and nothing but this code path ever wrote that column, so for
    // any conversation with messages the notice collided and the whole delete answered 500. The
    // account could not be deleted at all, which is the one failure a person cannot work around.
    const owner = await newUser("صاحب");
    const member = await newUser("عضو");
    await befriend(owner, member);
    const created = await api("/groups", { token: owner.token, body: { name: "جروب فيه رسائل" } });
    const groupId = created.body.id ?? created.body.group?.id;
    const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [member.id] } });
    await api(`/groups/invites/${invite.body.created[0]}/accept`, { method: "POST", token: member.token, body: {} });
    const conversation = await api("/conversations/group", { token: owner.token, body: { group_id: groupId } });
    const conversationId = conversation.body.id;
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: owner.token,
      body: { client_id: `notice-${groupId}`, type: "text", body: "رمضان كريم" },
    });

    const deleted = await api("/accounts/me", { token: owner.token, method: "DELETE" });
    expect(deleted.status).toBe(204);

    const messages = await api(`/conversations/${conversationId}/messages`, { token: member.token });
    const notice = (messages.body.items ?? []).find((m: any) => m.body === SYSTEM_NOTICE);
    expect(notice).toBeTruthy();
    expect(notice.seq).toBe((sent.body.seq ?? sent.body.message?.seq) + 1);
    const seqs = (messages.body.items ?? []).map((m: any) => m.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("deletes a group whose owner was the only member", async () => {
    const owner = await newUser();
    const created = await api("/groups", { token: owner.token, body: { name: "جروب لوحدي" } });
    const groupId = created.body.id ?? created.body.group?.id;

    expect((await api("/accounts/me", { token: owner.token, method: "DELETE" })).status).toBe(204);
    const row = await env.DB.prepare(`SELECT id FROM groups WHERE id = ?`).bind(groupId).first();
    expect(row).toBeNull();
  });

  it("keeps a gift the recipient received, with the sender tombstoned", async () => {
    const sender = await newUser("مرسل");
    const receiver = await newUser("مستقبل");
    await befriend(sender, receiver);
    const catalog = await api("/gifts/catalog", { token: sender.token });
    const gift = (catalog.body.items ?? catalog.body.gifts ?? catalog.body.catalog ?? [])[0];
    const sent = await api("/gifts", {
      token: sender.token,
      body: { to_user_id: receiver.id, gift_id: gift.id, message: "كل سنة وانت طيب" },
    });
    expect(sent.status).toBeLessThan(300);

    expect((await api("/accounts/me", { token: sender.token, method: "DELETE" })).status).toBe(204);

    const received = await api("/gifts/received", { token: receiver.token });
    expect(received.status).toBe(200);
    const items = received.body.items ?? received.body.gifts ?? [];
    expect(items.length).toBe(1);
    expect(items[0].sender_deleted).toBe(true);
    expect(items[0].from).toBeNull();
  });

  it("leaves no row of the person behind in any table that hangs off them", async () => {
    const user = await newUser();
    await api("/points/events", { token: user.token, body: { kind: "adhkar_morning" } });
    await api("/fajr/records", { token: user.token, body: { date: "2026-03-01" } });
    expect((await api("/accounts/me", { token: user.token, method: "DELETE" })).status).toBe(204);

    for (const [table, column] of [
      ["users", "id"],
      ["devices", "user_id"],
      ["sessions", "user_id"],
      ["user_settings", "user_id"],
      ["point_accounts", "user_id"],
      ["point_events", "user_id"],
      ["fajr_records", "user_id"],
      ["notifications", "user_id"],
      ["conversation_members", "user_id"],
      ["group_members", "user_id"],
      ["friends", "user_id"],
    ] as const) {
      const row = await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).bind(user.id).first<{
        n: number;
      }>();
      expect({ table, n: row?.n }).toEqual({ table, n: 0 });
    }
  });
});

describe("the name an account starts with", () => {
  it("takes the name the app collected at sign-up, and says when the name is only the server's", async () => {
    const named = await api("/auth/anonymous", {
      method: "POST",
      body: { device_id: "named-device-1", platform: "android", display_name: "أحمد" },
    });
    expect(named.status).toBe(201);
    expect(named.body.user.display_name).toBe("أحمد");
    expect(named.body.user.display_name_is_default).toBe(false);

    const guest = await api("/auth/anonymous", {
      method: "POST",
      body: { device_id: "guest-device-1", platform: "android" },
    });
    expect(guest.body.user.display_name_is_default).toBe(true);
    expect(guest.body.user.display_name).toMatch(/^ضيف /);

    // Naming yourself afterwards clears the flag, so the app stops asking.
    const token = guest.body.tokens.access_token;
    const patched = await api("/me", { method: "PATCH", token, body: { display_name: "منى" } });
    expect(patched.body.display_name).toBe("منى");
    expect(patched.body.display_name_is_default).toBe(false);
  });

  it("refuses a name made of control characters", async () => {
    const bad = await api("/auth/anonymous", {
      method: "POST",
      body: { device_id: "bad-name-device", display_name: "أحمد\n\u0000" },
    });
    expect(bad.status).toBe(400);
  });
});
