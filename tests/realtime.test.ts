import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { api, befriend, makeGroup, newUser } from "./helpers";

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
    socket.addEventListener("message", (event) => {
      clearTimeout(timer);
      resolve(JSON.parse(String(event.data)));
    }, { once: true });
  });
}

describe("realtime fan-out", () => {
  it("rejects an upgrade without a valid token", async () => {
    const res = await SELF.fetch("https://api.test/v1/ws?token=bogus", { headers: { upgrade: "websocket" } });
    expect(res.status).toBe(401);
  });

  it("delivers a new message to the other member's open socket", async () => {
    const a = await newUser("أ");
    const b = await newUser("ب");
    const { conversationId } = await befriend(a, b);

    const socket = await connect(b.token);
    const waiting = nextEvent(socket);
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "realtime-0001", type: "text", body: "وصلت؟" },
    });
    const event = await waiting;
    expect(event.event).toBe("message.new");
    expect(event.data.body).toBe("وصلت؟");
    expect(event.data.conversation_id).toBe(conversationId);
    socket.close();
  });

  it("carries mentions in the socket event, not only in the thread", async () => {
    const a = await newUser("أحمد");
    const b = await newUser("مريم");
    const c = await newUser("يوسف");
    const { conversationId } = await makeGroup(a, [b, c]);

    const socket = await connect(b.token);
    const waiting = nextEvent(socket);
    await api(`/conversations/${conversationId}/messages`, {
      token: a.token,
      body: { client_id: "realtime-mention-1", type: "text", body: "@مريم انظري", mentions: [b.id] },
    });
    const event = await waiting;
    expect(event.event).toBe("message.new");
    expect(event.data.mentions).toEqual([b.id]);
    expect(event.data.mention_users[0].display_name).toBe("مريم");
    socket.close();
  });
});
