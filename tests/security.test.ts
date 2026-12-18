import { describe, expect, it } from "vitest";
import { api, befriend, newUser, setUsername } from "./helpers";

describe("security: conversation access", () => {
  it("opens a direct conversation only with a friend, and refuses a blocked one", async () => {
    // Knowing a number is no longer enough to start a chat: a stranger gets `403 not_connected`,
    // and the app turns that into a friend request. A block is still refused, with its own code.
    const a = await newUser("أ");
    const b = await newUser("ب");
    const stranger = await api("/conversations/direct", { token: a.token, body: { user_id: b.id } });
    expect(stranger.status).toBe(403);
    expect(stranger.body.error.code).toBe("not_connected");

    const { conversationId } = await befriend(a, b);
    const open = await api("/conversations/direct", { token: a.token, body: { user_id: b.id } });
    expect(open.status).toBe(200);
    expect(open.body.peer.id).toBe(b.id);
    expect(open.body.id).toBe(conversationId);

    await api("/blocks", { method: "POST", token: b.token, body: { user_id: a.id } });
    const blocked = await api("/conversations/direct", { token: a.token, body: { user_id: b.id } });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("forbidden");
  });

  it("hides a conversation from a user who is not a member", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const outsider = await newUser("ج");
    const { conversationId } = await befriend(a, b);
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "client-0001", type: "text", body: "سر بيننا" },
    });

    const peek = await api(`/conversations/${conversationId}/messages`, { token: outsider.token });
    expect(peek.status).toBe(404);

    const send = await api(`/conversations/${conversationId}/messages`, {
      token: outsider.token,
      body: { client_id: "client-0002", type: "text", body: "أنا هنا" },
    });
    expect(send.status).toBe(404);
  });

  it("drops a removed group member's access to the history immediately", async () => {
    const owner = await newUser("المالك");
    const member = await newUser("عضو");

    const group = await api("/groups", { token: owner.token, body: { name: "مجموعة الاختبار" } });
    expect(group.status).toBe(201);
    const groupId = group.body.id as string;
    const conversationId = group.body.conversation_id as string;

    const joined = await api("/groups/join", { token: member.token, body: { join_code: group.body.join_code } });
    expect(joined.status).toBe(200);

    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: owner.token,
      body: { client_id: "client-1000", type: "text", body: "رسالة للمجموعة" },
    });
    expect(sent.status).toBe(201);

    const before = await api(`/conversations/${conversationId}/messages`, { token: member.token });
    expect(before.status).toBe(200);
    expect(before.body.items.length).toBe(1);

    const kicked = await api(`/groups/${groupId}/members/${member.id}`, { method: "DELETE", token: owner.token });
    expect(kicked.status).toBe(204);

    const after = await api(`/conversations/${conversationId}/messages`, { token: member.token });
    expect(after.status).toBe(404);

    const afterSend = await api(`/conversations/${conversationId}/messages`, {
      token: member.token,
      body: { client_id: "client-1001", type: "text", body: "بعد الطرد" },
    });
    expect(afterSend.status).toBe(404);

    const groupView = await api(`/groups/${groupId}`, { token: member.token });
    expect(groupView.status).toBe(404);
  });

  it("does not let an admin remove the owner", async () => {
    const owner = await newUser("المالك");
    const admin = await newUser("مشرف");
    const group = await api("/groups", { token: owner.token, body: { name: "مجموعة" } });
    await api("/groups/join", { token: admin.token, body: { join_code: group.body.join_code } });
    const promoted = await api(`/groups/${group.body.id}/members/${admin.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "admin" },
    });
    expect(promoted.status).toBe(200);
    const attempt = await api(`/groups/${group.body.id}/members/${owner.id}`, { method: "DELETE", token: admin.token });
    expect(attempt.status).toBe(403);
  });

  it("only lets the sender delete a message", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "client-2000", type: "text", body: "رسالة" },
    });
    const attempt = await api(`/messages/${sent.body.id}`, { method: "DELETE", token: b.token });
    expect(attempt.status).toBe(403);
    const own = await api(`/messages/${sent.body.id}`, { method: "DELETE", token: a.token });
    expect(own.status).toBe(204);
  });
});

describe("security: blocking", () => {
  it("stops a blocked user from sending a friend request or a message", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    await befriend(a, b);
    const block = await api("/blocks", { token: a.token, body: { user_id: b.id } });
    expect(block.status).toBe(201);

    const blockedRequest = await api("/friends/requests", { token: b.token, body: { user_id: a.id } });
    expect(blockedRequest.status).toBe(403);

    const direct = await api("/conversations/direct", { token: b.token, body: { user_id: a.id } });
    expect(direct.status).toBe(403);
  });

  it("keeps a blocked user out of search results", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    await setUsername(b, "hidden_friend");
    const found = await api("/users/search?q=hidden", { token: a.token });
    expect(found.body.items.some((u: any) => u.id === b.id)).toBe(true);
    await api("/blocks", { token: a.token, body: { user_id: b.id } });
    const afterBlock = await api("/users/search?q=hidden", { token: a.token });
    expect(afterBlock.body.items.some((u: any) => u.id === b.id)).toBe(false);
  });
});

describe("security: usernames", () => {
  it("refuses reserved names and names that are already taken", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const reserved = await api("/me/username", { method: "PUT", token: a.token, body: { username: "admin" } });
    expect(reserved.status).toBe(400);
    const bad = await api("/me/username", { method: "PUT", token: a.token, body: { username: "a b" } });
    expect(bad.status).toBe(400);
    await setUsername(a, "ahmed_92");
    const taken = await api("/me/username", { method: "PUT", token: b.token, body: { username: "ahmed_92" } });
    expect(taken.status).toBe(409);
  });
});

describe("security: points are server-authoritative", () => {
  it("ignores a client-supplied amount and credits nothing on replay", async () => {
    const a = await newUser("أ");
    const first = await api("/points/events", {
      token: a.token,
      body: { kind: "quran_page", source_id: "page:1", amount: 9999 },
    });
    expect(first.status).toBe(200);
    expect(first.body.awarded).toBe(5);
    expect(first.body.balance).toBe(5);

    const replay = await api("/points/events", {
      token: a.token,
      body: { kind: "quran_page", source_id: "page:1", amount: 9999 },
    });
    expect(replay.body.duplicate).toBe(true);
    expect(replay.body.awarded).toBe(0);

    const summary = await api("/points", { token: a.token });
    expect(summary.body.balance).toBe(5);
  });

  it("rejects an unknown points kind", async () => {
    const a = await newUser("أ");
    const res = await api("/points/events", { token: a.token, body: { kind: "free_money", source_id: "x" } });
    expect(res.status).toBe(400);
  });
});

describe("security: media", () => {
  it("rejects a file whose bytes do not match an allowed image type", async () => {
    const a = await newUser("أ");
    const form = new FormData();
    form.append("kind", "image");
    form.append("file", new File([new TextEncoder().encode("<html>not an image</html>")], "x.png", { type: "image/png" }));
    const res = await api("/media", { token: a.token, form });
    expect(res.status).toBe(415);
  });

  it("rejects a sticker larger than the sticker limit", async () => {
    const a = await newUser("أ");
    const big = new Uint8Array(1024 * 1024 + 10);
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const form = new FormData();
    form.append("kind", "sticker");
    form.append("file", new File([big], "big.png", { type: "image/png" }));
    const res = await api("/media", { token: a.token, form });
    expect(res.status).toBe(413);
  });

  it("serves media to its owner and to conversation members, and 404s for everyone else", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const outsider = await newUser("ج");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const form = new FormData();
    form.append("kind", "image");
    form.append("file", new File([png], "tiny.png", { type: "image/png" }));
    const upload = await api("/media", { token: a.token, form });
    expect(upload.status).toBe(201);
    const mediaId = upload.body.id as string;

    const ownerRead = await api(`/media/${mediaId}`, { token: a.token });
    expect(ownerRead.status).toBe(200);

    const strangerRead = await api(`/media/${mediaId}`, { token: outsider.token });
    expect(strangerRead.status).toBe(404);

    const { conversationId } = await befriend(a, b);
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "client-3000", type: "image", media_id: mediaId },
    });
    const memberRead = await api(`/media/${mediaId}`, { token: b.token });
    expect(memberRead.status).toBe(200);
  });
});

describe("security: group avatars", () => {
  it("serves a group avatar to that group's members, and stops serving it to a removed one", async () => {
    const owner = await newUser("مالك");
    const friend = await newUser("صديق");
    const outsider = await newUser("غريب");
    await befriend(owner, friend);
    const group = await api("/groups", { token: owner.token, body: { name: "مجموعة الصورة" } });
    const groupId = group.body.id as string;
    const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [friend.id] } });
    await api(`/groups/invites/${invite.body.created[0]}/accept`, { method: "POST", token: friend.token, body: {} });

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const form = new FormData();
    form.append("kind", "image");
    form.append("file", new File([png], "group.png", { type: "image/png" }));
    const upload = await api("/media", { token: owner.token, form });
    expect(upload.status).toBe(201);
    const mediaId = upload.body.id as string;

    const set = await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { avatar_media_id: mediaId } });
    expect(set.status).toBe(200);
    expect(set.body.avatar_url).toContain(mediaId);

    expect((await api(`/media/${mediaId}`, { token: friend.token })).status).toBe(200);
    expect((await api(`/media/${mediaId}`, { token: outsider.token })).status).toBe(404);

    // The same rule as the group's history: removal takes the picture away too.
    const removed = await api(`/groups/${groupId}/members/${friend.id}`, { method: "DELETE", token: owner.token });
    expect(removed.status).toBe(204);
    expect((await api(`/media/${mediaId}`, { token: friend.token })).status).toBe(404);
  });
});

describe("security: tokens", () => {
  it("rejects a missing or malformed access token", async () => {
    const anonymous = await api("/me");
    expect(anonymous.status).toBe(401);
    const forged = await api("/me", { token: "not.a.jwt" });
    expect(forged.status).toBe(401);
  });

  it("revokes the device session when a rotated refresh token is replayed", async () => {
    const a = await newUser("أ");
    const first = await api("/auth/refresh", { body: { refresh_token: a.refresh } });
    expect(first.status).toBe(200);
    const second = await api("/auth/refresh", { body: { refresh_token: a.refresh } });
    expect(second.status).toBe(401);
    const afterRevoke = await api("/auth/refresh", { body: { refresh_token: first.body.tokens.refresh_token } });
    expect(afterRevoke.status).toBe(401);
  });
});

describe("a database over its budget is a 503, not a server error", () => {
  it("recognises D1's overload message", async () => {
    const { isD1Overload } = await import("../src/lib/d1");
    expect(isD1Overload(new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window."))).toBe(true);
    expect(isD1Overload(new Error("some other failure"))).toBe(false);
  });

  it("retries once and then answers with the first failure", async () => {
    const { retryOnOverload } = await import("../src/lib/d1");
    const overload = () => new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    let calls = 0;
    const recovered = await retryOnOverload(async () => {
      calls += 1;
      if (calls === 1) throw overload();
      return "ok";
    });
    expect(recovered).toBe("ok");
    expect(calls).toBe(2);

    let failing = 0;
    await expect(
      retryOnOverload(async () => {
        failing += 1;
        throw overload();
      }),
    ).rejects.toThrow(/overloaded/);
    expect(failing).toBe(2);

    // Anything that is not the overload guard is not retried: a real bug must not be repeated.
    let other = 0;
    await expect(
      retryOnOverload(async () => {
        other += 1;
        throw new Error("no such table");
      }),
    ).rejects.toThrow(/no such table/);
    expect(other).toBe(1);
  });
});
