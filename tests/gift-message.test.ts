import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { api, befriend, newUser } from "./helpers";

async function connect(token: string): Promise<WebSocket> {
  const res = await SELF.fetch(`https://api.test/v1/ws?token=${encodeURIComponent(token)}`, {
    headers: { upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const socket = res.webSocket;
  if (!socket) throw new Error("no webSocket on the upgrade response");
  socket.accept();
  return socket;
}

function nextEvent(socket: WebSocket, timeoutMs = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for a socket event")), timeoutMs);
    socket.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(event.data)));
      },
      { once: true },
    );
  });
}

describe("a gift sent in a conversation is a message in that conversation", () => {
  it("lands in the thread with the gift in its metadata, and arrives on the socket", async () => {
    const a = await newUser("سالم");
    const b = await newUser("منى");
    const { conversationId } = await befriend(a, b);

    const socket = await connect(b.token);
    const waiting = nextEvent(socket);
    const sent = await api("/gifts", {
      token: a.token,
      body: {
        to_user_id: b.id,
        gift_id: "gift_lantern",
        message: "كل سنة وانت طيب",
        conversation_id: conversationId,
      },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.chat_message.type).toBe("gift");
    expect(sent.body.chat_message.metadata.gift_id).toBe("gift_lantern");
    expect(sent.body.chat_message.metadata.name_ar).toBe("فانوس رمضان");
    expect(sent.body.chat_message.metadata.emoji).toBe("🏮");
    expect(sent.body.chat_message.body).toBe("كل سنة وانت طيب");

    // The recipient's socket got it as a normal message event, so the bubble appears live.
    const event = await waiting;
    expect(event.event).toBe("message.new");
    expect(event.data.type).toBe("gift");
    expect(event.data.metadata.gift_id).toBe("gift_lantern");
    expect(event.data.conversation_id).toBe(conversationId);
    socket.close();

    // And it is in the thread for both of them, not only in /gifts/received.
    for (const user of [a, b]) {
      const thread = await api(`/conversations/${conversationId}/messages`, { token: user.token });
      expect(thread.status).toBe(200);
      const gifts = thread.body.items.filter((m: any) => m.type === "gift");
      expect(gifts).toHaveLength(1);
      expect(gifts[0].metadata.name_ar).toBe("فانوس رمضان");
    }
    // The gift itself is still recorded where it was before.
    const received = await api("/gifts/received", { token: b.token });
    expect(received.body.items[0].gift.id).toBe("gift_lantern");
  });

  it("does not add a second message when the same send is retried", async () => {
    const a = await newUser("سالم");
    const b = await newUser("منى");
    const { conversationId } = await befriend(a, b);
    const body = {
      to_user_id: b.id,
      gift_id: "gift_dates",
      conversation_id: conversationId,
      client_id: "gift-retry-0001",
    };
    const first = await api("/gifts", { token: a.token, body });
    expect(first.status).toBe(201);
    const again = await api("/gifts", { token: a.token, body });
    expect(again.status).toBe(201);
    // The retry returns the message that already exists rather than a second copy of it.
    expect(again.body.chat_message.id).toBe(first.body.chat_message.id);

    const thread = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(thread.body.items.filter((m: any) => m.type === "gift")).toHaveLength(1);
  });

  it("says thank you as a card in the same thread", async () => {
    const a = await newUser("سالم");
    const b = await newUser("منى");
    const { conversationId } = await befriend(a, b);
    const sent = await api("/gifts", {
      token: a.token,
      body: { to_user_id: b.id, gift_id: "gift_heart", conversation_id: conversationId },
    });
    const thanks = await api(`/gifts/${sent.body.id}/thank`, { token: b.token, method: "POST" });
    expect(thanks.status).toBe(204);

    const thread = await api(`/conversations/${conversationId}/messages`, { token: a.token });
    const cards = thread.body.items.filter((m: any) => m.type === "card");
    expect(cards).toHaveLength(1);
    expect(cards[0].metadata.card_type).toBe("thank_you");
    expect(cards[0].metadata.gift_id).toBe("gift_heart");
    expect(cards[0].sender.user_id).toBe(b.id);
  });

  it("a gift with no conversation is still a gift, and adds nothing to any thread", async () => {
    const a = await newUser("سالم");
    const b = await newUser("منى");
    const { conversationId } = await befriend(a, b);
    const sent = await api("/gifts", { token: a.token, body: { to_user_id: b.id, gift_id: "gift_star" } });
    expect(sent.status).toBe(201);
    expect(sent.body.chat_message).toBeNull();
    const thread = await api(`/conversations/${conversationId}/messages`, { token: b.token });
    expect(thread.body.items).toHaveLength(0);
  });

  it("a card can also be sent straight into a conversation as a message", async () => {
    const a = await newUser("سالم");
    const b = await newUser("منى");
    const { conversationId } = await befriend(a, b);
    const sent = await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: {
        client_id: "card-direct-0001",
        type: "card",
        metadata: { card_type: "eid", name_ar: "بطاقة عيد", emoji: "🎉" },
      },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.type).toBe("card");
    expect(sent.body.metadata.card_type).toBe("eid");
  });
});
