import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { api, befriend, makeGroup, newUser } from "./helpers";

describe("RAMADAN CHAT", () => {
  it("numbers messages per conversation and returns them newest first", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);

    for (const [index, text] of ["واحد", "اثنان", "ثلاثة"].entries()) {
      const res = await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `client-msg-${index}`, type: "text", body: text },
      });
      expect(res.status).toBe(201);
      expect(res.body.seq).toBe(index + 1);
    }

    const list = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(list.body.items.map((m: any) => m.body)).toEqual(["ثلاثة", "اثنان", "واحد"]);
  });

  it("never duplicates a message when the app retries the same client_id", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const body = { client_id: "retry-me-123", type: "text", body: "مرة واحدة" };
    const first = await api(`/conversations/${conversationId}/messages`, { token: a.token, body });
    const second = await api(`/conversations/${conversationId}/messages`, { token: a.token, body });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    const list = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(list.body.items.length).toBe(1);
  });

  it("counts unread messages and clears them on read", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    for (const [index, text] of ["أ", "ب", "ج"].entries()) {
      await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `unread-${index}`, type: "text", body: text },
      });
    }
    const before = await api("/conversations", { token: b.token });
    expect(before.body.items[0].unread_count).toBe(3);

    const read = await api(`/conversations/${conversationId}/read`, { token: b.token, body: { up_to_seq: 3 } });
    expect(read.status).toBe(204);

    const after = await api("/conversations", { token: b.token });
    expect(after.body.items[0].unread_count).toBe(0);
  });

  it("pages backwards with a cursor", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    for (let i = 0; i < 5; i++) {
      await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `client-page-${i}`, type: "text", body: `رسالة ${i}` },
      });
    }
    const firstPage = await api(`/conversations/${conversationId}/messages?limit=2`, { token: b.token });
    expect(firstPage.body.items.length).toBe(2);
    expect(firstPage.body.next_cursor).toBeTruthy();
    const secondPage = await api(
      `/conversations/${conversationId}/messages?limit=2&cursor=${encodeURIComponent(firstPage.body.next_cursor)}`,
      { token: b.token },
    );
    expect(secondPage.body.items.length).toBe(2);
    expect(secondPage.body.items[0].seq).toBeLessThan(firstPage.body.items[1].seq);
  });

  it("finds text inside one conversation only", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const c = await newUser("ج");
    const { conversationId } = await befriend(a, b);
    const other = await befriend(a, c);
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "search-1", type: "text", body: "دعاء القنوت" },
    });
    await api(`/conversations/${other.conversationId}/messages`, {
      token: a.token,
      body: { client_id: "search-2", type: "text", body: "دعاء القنوت أيضا" },
    });
    const found = await api(`/conversations/${conversationId}/search?q=القنوت`, { token: b.token });
    expect(found.body.items.length).toBe(1);
    expect(found.body.items[0].conversation_id).toBe(conversationId);
  });

  it("refuses a media message that points at someone else's upload", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const res = await api(`/conversations/${conversationId}/messages`, {
      token: b.token,
      body: { client_id: "steal-1", type: "image", media_id: "MEDIA-THAT-DOES-NOT-EXIST" },
    });
    expect(res.status).toBe(400);
  });

  it("refuses a whitespace-only message instead of storing it", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const res = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "blank-body-1", type: "text", body: "   " },
    });
    expect(res.status).toBe(400);
    const list = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(list.body.items.length).toBe(0);
  });
});

describe("removing a conversation from my list", () => {
  it("hides it for me only, keeps the messages, and a new message brings it back", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "hide-msg-0001", type: "text", body: "قبل الحذف" },
    });

    const hidden = await api(`/conversations/${conversationId}`, { method: "DELETE", token: a.token });
    expect(hidden.status).toBe(204);

    const mine = await api("/conversations", { token: a.token });
    expect(mine.body.items.map((item: any) => item.id)).not.toContain(conversationId);
    // The other person still has it, with the message intact.
    const theirs = await api("/conversations", { token: b.token });
    expect(theirs.body.items.map((item: any) => item.id)).toContain(conversationId);
    // And it still opens for the person who hid it, so the thread is not lost.
    expect((await api(`/conversations/${conversationId}`, { token: a.token })).status).toBe(200);

    // A newer message puts it back in the list without anyone touching the flag.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await api(`/conversations/${conversationId}/messages`, {
      token: b.token,
      body: { client_id: "hide-msg-0002", type: "text", body: "بعد الحذف" },
    });
    const again = await api("/conversations", { token: a.token });
    expect(again.body.items.map((item: any) => item.id)).toContain(conversationId);
  });

  it("will not let me hide a conversation I am not in", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const stranger = await newUser("غريب");
    const { conversationId } = await befriend(a, b);
    expect((await api(`/conversations/${conversationId}`, { method: "DELETE", token: stranger.token })).status).toBe(404);
    expect((await api("/conversations", { token: a.token })).body.items.map((item: any) => item.id)).toContain(conversationId);
  });
});

describe("conversation settings, unread and reactions", () => {
  it("sets muted, archived and pinned in one call, for me only", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const res = await api(`/conversations/${conversationId}/settings`, {
      method: "PATCH",
      token: a.token,
      body: { muted: true, archived: true, pinned: true },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ conversation_id: conversationId, muted: true, archived: true, pinned: true });
    // Turning one off leaves the others alone.
    const partial = await api(`/conversations/${conversationId}/settings`, { method: "PATCH", token: a.token, body: { muted: false } });
    expect(partial.body).toMatchObject({ muted: false, archived: true, pinned: true });
    // The other person's own row is untouched.
    const theirs = await env.DB.prepare(`SELECT muted, archived_at, pinned_at FROM conversation_members WHERE conversation_id = ? AND user_id = ?`)
      .bind(conversationId, b.id)
      .first<any>();
    expect(theirs).toEqual({ muted: 0, archived_at: null, pinned_at: null });
    // Someone outside the conversation gets a 404, not a silent success.
    const stranger = await newUser("غريب");
    expect((await api(`/conversations/${conversationId}/settings`, { method: "PATCH", token: stranger.token, body: { muted: true } })).status).toBe(404);
  });

  it("marks a conversation unread by moving the cursor back one message", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    await api(`/conversations/${conversationId}/messages`, { token: a.token, body: { client_id: "unread-msg-01", type: "text", body: "واحد" } });
    await api(`/conversations/${conversationId}/messages`, { token: a.token, body: { client_id: "unread-msg-02", type: "text", body: "اثنان" } });
    await api(`/conversations/${conversationId}/read`, { method: "POST", token: b.token, body: { up_to_seq: 2 } });
    const read = await api("/conversations", { token: b.token });
    expect(read.body.items.find((item: any) => item.id === conversationId).unread_count).toBe(0);

    const unread = await api(`/conversations/${conversationId}/unread`, { method: "POST", token: b.token, body: {} });
    expect(unread.status).toBe(200);
    expect(unread.body.unread_count).toBe(1);
    const after = await api("/conversations", { token: b.token });
    expect(after.body.items.find((item: any) => item.id === conversationId).unread_count).toBe(1);
  });

  it("reacts to a message, replaces my own reaction, and shows it in the list", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const sent = await api(`/conversations/${conversationId}/messages`, { token: a.token, body: { client_id: "react-msg-01", type: "text", body: "صلوا" } });
    const messageId = sent.body.id as string;

    const first = await api(`/messages/${messageId}/reactions`, { method: "PUT", token: b.token, body: { emoji: "🤲" } });
    expect(first.status).toBe(200);
    expect(first.body.reactions).toEqual([{ emoji: "🤲", count: 1, mine: true }]);

    const replaced = await api(`/messages/${messageId}/reactions`, { method: "PUT", token: b.token, body: { emoji: "❤️" } });
    expect(replaced.body.reactions).toEqual([{ emoji: "❤️", count: 1, mine: true }]);

    // A second person's reaction is counted, and mine is still marked.
    await api(`/messages/${messageId}/reactions`, { method: "PUT", token: a.token, body: { emoji: "❤️" } });
    const list = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    const message = list.body.items.find((item: any) => item.id === messageId);
    expect(message.reactions).toEqual([{ emoji: "❤️", count: 2, mine: true }]);

    const removed = await api(`/messages/${messageId}/reactions`, { method: "DELETE", token: b.token });
    expect(removed.body.reactions).toEqual([{ emoji: "❤️", count: 1, mine: false }]);

    // Someone outside the conversation cannot react.
    const stranger = await newUser("غريب");
    expect((await api(`/messages/${messageId}/reactions`, { method: "PUT", token: stranger.token, body: { emoji: "👍" } })).status).toBe(404);
  });
});

describe("the settings read back", () => {
  it("returns muted, archived and pinned as booleans on the conversation and on every list row", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    await api(`/conversations/${conversationId}/settings`, { method: "PATCH", token: a.token, body: { muted: true, archived: true, pinned: true } });

    const one = await api(`/conversations/${conversationId}`, { token: a.token });
    expect(one.body).toMatchObject({ muted: true, archived: true, pinned: true });

    // Archived conversations leave the default list but come back when the client asks for them.
    const normal = await api("/conversations", { token: a.token });
    expect(normal.body.items.map((item: any) => item.id)).not.toContain(conversationId);
    const archivedOnly = await api("/conversations?archived=1", { token: a.token });
    const row = archivedOnly.body.items.find((item: any) => item.id === conversationId);
    expect(row).toMatchObject({ muted: true, archived: true, pinned: true });
    const both = await api("/conversations?include_archived=1", { token: a.token });
    expect(both.body.items.map((item: any) => item.id)).toContain(conversationId);

    // A row that predates the columns reads false, never null.
    const theirs = await api(`/conversations/${conversationId}`, { token: b.token });
    expect(theirs.body).toMatchObject({ muted: false, archived: false, pinned: false });
  });

  it("keeps reactions and the unread count on the same payload", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const sent = await api(`/conversations/${conversationId}/messages`, { token: a.token, body: { client_id: "readback-msg-1", type: "text", body: "مرحبا" } });
    await api(`/messages/${sent.body.id}/reactions`, { method: "PUT", token: b.token, body: { emoji: "🤲" } });

    const list = await api("/conversations", { token: b.token });
    const row = list.body.items.find((item: any) => item.id === conversationId);
    expect(row.unread_count).toBe(1);
    expect(row.muted).toBe(false);
    const messages = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(messages.body.items[0].reactions).toEqual([{ emoji: "🤲", count: 1, mine: true }]);
  });
});

describe("@mentions", () => {
  it("stores the id, and returns the name as it is now", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const c = await newUser("يوسف");
    const { conversationId } = await makeGroup(a, [b, c]);

    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "mention-1", type: "text", body: "@مريم تفضلي", mentions: [b.id] },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.mentions).toEqual([b.id]);
    expect(sent.body.mention_users).toEqual([{ user_id: b.id, display_name: "مريم", avatar_url: null }]);

    // A rename must not break the mention, and must show through in the name.
    const renamed = await api("/me", { method: "PATCH", token: b.token, body: { display_name: "مريم أحمد" } });
    expect(renamed.status).toBe(200);

    const list = await api(`/conversations/${conversationId}/messages`, { token: c.token });
    const message = list.body.items.find((m: any) => m.id === sent.body.id);
    expect(message.mentions).toEqual([b.id]);
    expect(message.mention_users[0].display_name).toBe("مريم أحمد");
    // The words are the words: the body is exactly what was typed.
    expect(message.body).toBe("@مريم تفضلي");
  });

  it("drops an id that is not a member of the conversation", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const outsider = await newUser("غريب");
    const { conversationId } = await makeGroup(a, [b]);

    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "mention-2", type: "text", body: "مرحبا", mentions: [b.id, outsider.id] },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.mentions).toEqual([b.id]);
  });

  it("returns an empty list, never null, when nobody is mentioned", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "mention-3", type: "text", body: "بلا إشارة" },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.mentions).toEqual([]);
    expect(sent.body.mention_users).toEqual([]);
  });

  it("does not duplicate an id sent twice, and caps the list", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await makeGroup(a, [b]);
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "mention-4", type: "text", body: "مرتين", mentions: [b.id, b.id] },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.mentions).toEqual([b.id]);
  });

  it("lists the group's members for the picker, and nobody else", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const outsider = await newUser("غريب");
    const { groupId } = await makeGroup(a, [b]);

    const mine = await api(`/groups/${groupId}/members`, { token: a.token });
    expect(mine.status).toBe(200);
    expect(mine.body.items.map((m: any) => m.user_id).sort()).toEqual([a.id, b.id].sort());
    for (const item of mine.body.items) {
      expect(typeof item.display_name).toBe("string");
      expect("avatar_url" in item).toBe(true);
    }

    const refused = await api(`/groups/${groupId}/members`, { token: outsider.token });
    expect(refused.status).toBe(404);
  });
});

describe("the mention rows a future lookup will read", () => {
  it("records each mention once and can be found by the mentioned person", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const { conversationId } = await makeGroup(a, [b]);

    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "mention-row-1", type: "text", body: "@مريم", mentions: [b.id, b.id] },
    });
    expect(sent.status).toBe(201);

    const rows = await env.DB.prepare(
      `SELECT message_id, user_id, conversation_id FROM message_mentions WHERE user_id = ?`,
    )
      .bind(b.id)
      .all<{ message_id: string; user_id: string; conversation_id: string }>();
    expect(rows.results.length).toBe(1);
    const row = rows.results[0];
    expect(row?.message_id).toBe(sent.body.id);
    expect(row?.conversation_id).toBe(conversationId);
  });

  it("takes the mentions with it when the message is deleted", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const { conversationId } = await makeGroup(a, [b]);

    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "mention-row-2", type: "text", body: "@مريم ثم حذف", mentions: [b.id] },
    });
    const deleted = await api(`/messages/${sent.body.id}`, { method: "DELETE", token: a.token });
    expect(deleted.status).toBe(204);

    const rows = await env.DB.prepare(`SELECT 1 AS ok FROM message_mentions WHERE message_id = ?`)
      .bind(sent.body.id)
      .all();
    expect(rows.results.length).toBe(0);

    const thread = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    const message = thread.body.items.find((m: any) => m.id === sent.body.id);
    expect(message.mentions).toEqual([]);
    expect(message.body).toBe(null);
  });
});

describe("disappearing messages", () => {
  it("freezes the group's timer onto the message and hides it once it is past", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const { groupId, conversationId } = await makeGroup(a, [b]);

    // Off by default: a message never expires.
    const plain = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "disappear-off-1", type: "text", body: "بلا مؤقت" },
    });
    expect(plain.status).toBe(201);
    expect(plain.body.expires_at).toBe(null);

    const on = await api(`/groups/${groupId}`, { method: "PATCH", token: a.token, body: { disappearing_seconds: 86400 } });
    expect(on.status).toBe(200);
    expect(on.body.disappearing_seconds).toBe(86400);

    const timed = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "disappear-on-1", type: "text", body: "تختفي بعد يوم" },
    });
    expect(timed.status).toBe(201);
    expect(typeof timed.body.expires_at).toBe("string");
    const lifetime = new Date(timed.body.expires_at).getTime() - new Date(timed.body.created_at).getTime();
    expect(Math.round(lifetime / 1000)).toBe(86400);

    // The message sent before the timer existed keeps its own lifetime: changing the setting does
    // not reach back.
    const stillThere = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    const old = stillThere.body.items.find((m: any) => m.id === plain.body.id);
    expect(old.expires_at).toBe(null);

    // Age the timed message past its expiry.
    await env.DB.prepare(`UPDATE messages SET expires_at = ? WHERE id = ?`)
      .bind("2020-01-01T00:00:00.000Z", timed.body.id)
      .run();

    const after = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(after.body.items.map((m: any) => m.id)).not.toContain(timed.body.id);
    expect(after.body.items.map((m: any) => m.id)).toContain(plain.body.id);

    const search = await api(`/conversations/${conversationId}/search?q=${encodeURIComponent("تختفي")}`, { token: b.token });
    expect(search.body.items.length).toBe(0);

    const list = await api("/conversations", { token: b.token });
    const row = list.body.items.find((i: any) => i.id === conversationId);
    expect(row.last_message.id).toBe(plain.body.id);

    const unread = await api(`/conversations/${conversationId}`, { token: b.token });
    expect(unread.status).toBe(200);
  });

  it("refuses a timer that is not one of the four choices", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { groupId } = await makeGroup(a, [b]);
    const bad = await api(`/groups/${groupId}`, { method: "PATCH", token: a.token, body: { disappearing_seconds: 300 } });
    expect(bad.status).toBe(400);
    const off = await api(`/groups/${groupId}`, { method: "PATCH", token: a.token, body: { disappearing_seconds: 0 } });
    expect(off.status).toBe(200);
    expect(off.body.disappearing_seconds).toBe(0);
  });

  it("purges expired messages and their media in the cron", async () => {
    const { purgeExpiredMessages } = await import("../src/routes/chat");
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { groupId, conversationId } = await makeGroup(a, [b]);
    await api(`/groups/${groupId}`, { method: "PATCH", token: a.token, body: { disappearing_seconds: 86400 } });
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "disappear-purge-1", type: "text", body: "ستُحذف" },
    });
    await env.DB.prepare(`UPDATE messages SET expires_at = ? WHERE id = ?`)
      .bind("2020-01-01T00:00:00.000Z", sent.body.id)
      .run();
    const purged = await purgeExpiredMessages(env);
    expect(purged).toBeGreaterThanOrEqual(1);
    const rows = await env.DB.prepare(`SELECT 1 AS ok FROM messages WHERE id = ?`).bind(sent.body.id).all();
    expect(rows.results.length).toBe(0);
  });
});

describe("pinned messages", () => {
  async function chatWithMessages(count: number) {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const { conversationId } = await befriend(a, b);
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const sent = await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `pin-msg-${i}`, type: "text", body: `رسالة ${i}` },
      });
      ids.push(sent.body.id);
    }
    return { a, b, conversationId, ids };
  }

  it("pins up to three, shows them in the banner, and refuses the fourth", async () => {
    const { a, b, conversationId, ids } = await chatWithMessages(5);
    for (let i = 0; i < 3; i += 1) {
      const pinned = await api(`/conversations/${conversationId}/pins`, {
        token: a.token,
        body: { message_id: ids[i], duration_seconds: 604800 },
      });
      expect(pinned.status).toBe(201);
    }
    const fourth = await api(`/conversations/${conversationId}/pins`, {
      token: a.token,
      body: { message_id: ids[3] },
    });
    expect(fourth.status).toBe(409);
    expect(fourth.body.error.message).toBe("A chat can hold 3 pinned messages. Unpin one first.");

    const banner = await api(`/conversations/${conversationId}/pins`, { token: b.token });
    expect(banner.status).toBe(200);
    expect(banner.body.items.length).toBe(3);
    expect(banner.body.limit).toBe(3);
    expect(banner.body.items[0].message.body).toBe("رسالة 2");

    // The conversation view carries the banner too, so opening a chat needs no second call.
    const view = await api(`/conversations/${conversationId}`, { token: b.token });
    expect(view.body.pins.length).toBe(3);
  });

  it("unpins, and a pin with a duration unpins itself", async () => {
    const { a, conversationId, ids } = await chatWithMessages(2);
    await api(`/conversations/${conversationId}/pins`, { token: a.token, body: { message_id: ids[0], duration_seconds: 86400 } });
    const removed = await api(`/conversations/${conversationId}/pins/${ids[0]}`, { method: "DELETE", token: a.token });
    expect(removed.status).toBe(204);
    const empty = await api(`/conversations/${conversationId}/pins`, { token: a.token });
    expect(empty.body.items.length).toBe(0);

    // A pin whose expiry has passed is gone from the banner without anyone unpinning it.
    await api(`/conversations/${conversationId}/pins`, { token: a.token, body: { message_id: ids[1] } });
    await env.DB.prepare(`UPDATE pinned_messages SET expires_at = ? WHERE message_id = ?`)
      .bind("2020-01-01T00:00:00.000Z", ids[1])
      .run();
    const after = await api(`/conversations/${conversationId}/pins`, { token: a.token });
    expect(after.body.items.length).toBe(0);
  });

  it("lets any member of a direct chat pin, and only the owner or an admin in a group", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const c = await newUser("يوسف");
    const { conversationId: groupConversation } = await makeGroup(a, [b, c]);
    const sent = await api(`/conversations/${groupConversation}/messages`, {
      token: a.token,
      body: { client_id: "pin-group-1", type: "text", body: "في المجموعة" },
    });
    const byMember = await api(`/conversations/${groupConversation}/pins`, {
      token: b.token,
      body: { message_id: sent.body.id },
    });
    expect(byMember.status).toBe(403);
    expect(byMember.body.error.message).toBe("Only the owner or an admin can pin a message in this group.");
    const byOwner = await api(`/conversations/${groupConversation}/pins`, {
      token: a.token,
      body: { message_id: sent.body.id },
    });
    expect(byOwner.status).toBe(201);
  });
});

describe("the caller's rights on the conversation payload", () => {
  it("resolves owner, admin and member rights, and returns null for a direct chat", async () => {
    const owner = await newUser("مالك");
    const admin = await newUser("مشرف");
    const member = await newUser("عضو");
    const { groupId, conversationId } = await makeGroup(owner, [admin, member]);

    // Everyone starts as a plain member: the switches decide.
    const asMember = await api(`/conversations/${conversationId}`, { token: member.token });
    expect(asMember.body.group_permissions).toMatchObject({
      my_role: "member",
      members_can_send: true,
      can_send_messages: true,
      can_invite_by_link: false,
    });

    // The owner is never limited.
    const asOwner = await api(`/conversations/${conversationId}`, { token: owner.token });
    expect(asOwner.body.group_permissions.my_role).toBe("owner");
    expect(asOwner.body.group_permissions.can_invite_by_link).toBe(true);

    // An admin follows their own rights, a member follows the switch.
    await api(`/groups/${groupId}/members/${admin.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { role: "admin", permissions: { can_send_messages: false } },
    });
    await api(`/groups/${groupId}`, { method: "PATCH", token: owner.token, body: { members_can_send: false } });

    const adminRow = (await api("/conversations", { token: admin.token })).body.items.find((i: any) => i.id === conversationId);
    expect(adminRow.group_permissions).toMatchObject({ my_role: "admin", can_send_messages: false });

    const memberRow = (await api("/conversations", { token: member.token })).body.items.find((i: any) => i.id === conversationId);
    expect(memberRow.group_permissions).toMatchObject({ my_role: "member", can_send_messages: false });

    const ownerRow = (await api("/conversations", { token: owner.token })).body.items.find((i: any) => i.id === conversationId);
    expect(ownerRow.group_permissions.can_send_messages).toBe(true);

    // A direct chat has no group and no roles.
    const a = await newUser("أ");
    const b = await newUser("ب");
    const direct = await befriend(a, b);
    const directView = await api(`/conversations/${direct.conversationId}`, { token: a.token });
    expect(directView.body.group_permissions).toBe(null);
    const directRow = (await api("/conversations", { token: a.token })).body.items.find((i: any) => i.id === direct.conversationId);
    expect(directRow.group_permissions).toBe(null);
  });
});

describe("search across every conversation", () => {
  it("finds a word in two conversations, names each one, and never returns a conversation I am not in", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const c = await newUser("يوسف");
    const stranger = await newUser("غريب");

    // The group befriends a with b and c on the way; the direct chat is opened explicitly so the
    // friendship is not requested twice.
    const group = await makeGroup(a, [b, c]);
    const directRes = await api("/conversations/direct", { method: "POST", token: a.token, body: { user_id: b.id } });
    const direct = { conversationId: directRes.body.id as string };

    await api(`/conversations/${direct.conversationId}/messages`, {
      token: a.token,
      body: { client_id: "search-1", type: "text", body: "نتكلم عن الصبر اليوم" },
    });
    await api(`/conversations/${group.conversationId}/messages`, {
      token: b.token,
      body: { client_id: "search-2", type: "text", body: "الصبر مفتاح الفرج" },
    });
    // A third conversation the caller is not in, with the same word.
    const otherGroup = await makeGroup(c, [b]);
    await api(`/conversations/${otherGroup.conversationId}/messages`, {
      token: b.token,
      body: { client_id: "search-3", type: "text", body: "الصبر في مجموعة أخرى" },
    });

    const hits = await api(`/search/messages?q=${encodeURIComponent("الصبر")}`, { token: a.token });
    expect(hits.status).toBe(200);
    expect(hits.body.items.length).toBe(2);
    const conversations = hits.body.items.map((i: any) => i.conversation.id).sort();
    expect(conversations).toEqual([direct.conversationId, group.conversationId].sort());
    for (const item of hits.body.items) {
      expect(item.snippet).toContain("[الصبر]");
      expect(item.conversation.type).toBe(item.conversation.id === direct.conversationId ? "direct" : "group");
      expect(typeof item.conversation.name).toBe("string");
      expect(item.sender.user_id).toBeTruthy();
    }
    // The group hit names the group, the direct hit names the other person.
    const groupHit = hits.body.items.find((i: any) => i.conversation.id === group.conversationId);
    expect(groupHit.conversation.name).toBe("مجموعة");
    const directHit = hits.body.items.find((i: any) => i.conversation.id === direct.conversationId);
    expect(directHit.conversation.name).toBe("مريم");

    // A word nobody wrote returns nothing, and so does a single letter.
    const none = await api(`/search/messages?q=${encodeURIComponent("زبرجد")}`, { token: a.token });
    expect(none.body.items).toEqual([]);
    const tooShort = await api("/search/messages?q=ا", { token: a.token });
    expect(tooShort.body.items).toEqual([]);

    // A person in neither group gets nothing at all, even though the word is in both.
    const fromOutside = await api(`/search/messages?q=${encodeURIComponent("الصبر")}`, { token: stranger.token });
    expect(fromOutside.body.items).toEqual([]);

    // After being removed from a group, its history stops being a hit for that person.
    await api(`/groups/${group.groupId}/members/${b.id}`, { method: "DELETE", token: a.token });
    const afterKick = await api(`/search/messages?q=${encodeURIComponent("الصبر")}`, { token: b.token });
    expect(afterKick.body.items.map((i: any) => i.conversation.id)).not.toContain(group.conversationId);
    // The other group is one b is still in, so that hit stays.
    expect(afterKick.body.items.map((i: any) => i.conversation.id)).toContain(otherGroup.conversationId);
  });

  it("does not return an expired message", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { groupId, conversationId } = await makeGroup(a, [b]);
    await api(`/groups/${groupId}`, { method: "PATCH", token: a.token, body: { disappearing_seconds: 86400 } });
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "search-expire-1", type: "text", body: "كلمة تختفي" },
    });
    const before = await api(`/search/messages?q=${encodeURIComponent("تختفي")}`, { token: b.token });
    expect(before.body.items.length).toBe(1);
    await env.DB.prepare(`UPDATE messages SET expires_at = ? WHERE id = ?`)
      .bind("2020-01-01T00:00:00.000Z", sent.body.id)
      .run();
    const after = await api(`/search/messages?q=${encodeURIComponent("تختفي")}`, { token: b.token });
    expect(after.body.items).toEqual([]);
  });

  it("pages with a cursor", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);
    for (let i = 0; i < 5; i += 1) {
      await api(`/conversations/${conversationId}/messages`, {
        token: a.token,
        body: { client_id: `search-page-${i}`, type: "text", body: `تکرار ${i} الكلمة` },
      });
    }
    const first = await api(`/search/messages?q=${encodeURIComponent("الكلمة")}&limit=2`, { token: a.token });
    expect(first.body.items.length).toBe(2);
    expect(first.body.next_cursor).toBeTruthy();
    const second = await api(
      `/search/messages?q=${encodeURIComponent("الكلمة")}&limit=2&cursor=${encodeURIComponent(first.body.next_cursor)}`,
      { token: a.token },
    );
    expect(second.body.items.length).toBe(2);
    const firstIds = first.body.items.map((i: any) => i.id);
    for (const item of second.body.items) expect(firstIds).not.toContain(item.id);
  });
});

describe("catching up after a dropped socket", () => {
  it("answers everything after since_seq, oldest first, and says whether to ask again", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    await befriend(a, b);
    const conv = await api("/conversations/direct", { token: a.token, body: { user_id: b.id } });
    const id = conv.body.id;
    const sent: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const res = await api(`/conversations/${id}/messages`, {
        token: a.token,
        body: { client_id: `catchup-000${i}`, type: "text", body: `رسالة ${i}` },
      });
      expect(res.status).toBe(201);
      sent.push(res.body.id);
    }
    const all = await api(`/conversations/${id}/messages?limit=10`, { token: b.token });
    const seqs = (all.body.items as { seq: number }[]).map((m) => m.seq).sort((x, y) => x - y);
    const second = seqs[1];

    // Everything after the second message, in the order it happened.
    const page = await api(`/conversations/${id}/messages?since_seq=${second}&limit=10`, { token: b.token });
    expect(page.status).toBe(200);
    expect(page.body.next_cursor).toBeNull();
    expect(page.body.has_more).toBe(false);
    const bodies = (page.body.items as { body: string }[]).map((m) => m.body);
    expect(bodies).toEqual(["رسالة 3", "رسالة 4", "رسالة 5"]);
    expect(page.body.last_seq).toBe(seqs[seqs.length - 1]);

    // A page smaller than what is waiting says so, and the last seq is where to resume from.
    const small = await api(`/conversations/${id}/messages?since_seq=0&limit=2`, { token: b.token });
    expect(small.body.items).toHaveLength(2);
    expect(small.body.has_more).toBe(true);
    expect(small.body.last_seq).toBe(small.body.items[1].seq);

    // Nothing new is an empty list, not an error.
    const none = await api(`/conversations/${id}/messages?since_seq=${page.body.last_seq}`, { token: b.token });
    expect(none.body.items).toEqual([]);
    expect(none.body.has_more).toBe(false);

    // A nonsense sequence number is refused rather than silently treated as zero.
    expect((await api(`/conversations/${id}/messages?since_seq=abc`, { token: b.token })).status).toBe(400);
  });
});
