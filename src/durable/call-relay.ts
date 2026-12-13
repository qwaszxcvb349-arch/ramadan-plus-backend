/**
 * The fallback path for a call whose two networks cannot reach each other.
 *
 * This is not TURN. There is no free TURN relay left for this project, so when ICE genuinely fails
 * to find a working candidate pair the two phones connect here instead and their audio goes through
 * a WebSocket that this object forwards. That means TCP, head-of-line blocking, and one more hop,
 * which is why the contract says audio only: video over this path would be a worse lie than saying
 * "audio only".
 *
 * The object holds at most two sockets and forwards whatever one sends to the other. It stores
 * nothing, and it cannot read the media: the phones' DTLS-SRTP encryption runs end to end through
 * it, exactly as it would through a TURN server.
 *
 * The frames are bounded. A relayed audio frame is tens of bytes; anything over 16 KB is not a
 * phone call and is dropped with the socket closed, so this cannot be turned into a file transfer.
 */
const MAX_FRAME_BYTES = 16 * 1024;

export class CallRelay implements DurableObject {
  private sockets = new Map<string, WebSocket>();
  private relayed = 0;

  constructor(private state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if (request.headers.get("upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const userId = request.headers.get("x-user-id") ?? "";
      if (!userId) return new Response("missing user", { status: 400 });
      // Two participants, no spectators, and a reconnect replaces the old socket rather than
      // opening a third one.
      const existing = this.sockets.get(userId);
      if (existing) {
        try {
          existing.close(1000, "replaced");
        } catch {
          // already gone
        }
        this.sockets.delete(userId);
      }
      if (this.sockets.size >= 2) return new Response("relay full", { status: 429 });

      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]] as [WebSocket, WebSocket];
      server.accept();
      this.sockets.set(userId, server);
      const drop = () => this.sockets.delete(userId);
      server.addEventListener("close", drop);
      server.addEventListener("error", drop);
      server.addEventListener("message", (event) => {
        const size = typeof event.data === "string" ? event.data.length : (event.data as ArrayBuffer).byteLength;
        if (size > MAX_FRAME_BYTES) {
          try {
            server.close(1009, "frame too large");
          } catch {
            // already gone
          }
          drop();
          return;
        }
        this.relayed += 1;
        for (const [otherId, other] of this.sockets) {
          if (otherId === userId) continue;
          try {
            other.send(event.data);
          } catch {
            this.sockets.delete(otherId);
          }
        }
      });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/stats") {
      return new Response(
        JSON.stringify({ participants: this.sockets.size, relayed: this.relayed, max_frame_bytes: MAX_FRAME_BYTES }),
        { headers: { "content-type": "application/json" } },
      );
    }

    // The call ended: close both sockets rather than leave a relay open for a call nobody is on.
    if (url.pathname === "/close" && request.method === "POST") {
      const closing = this.sockets.size;
      for (const socket of [...this.sockets.values()]) {
        try {
          socket.close(1000, "call ended");
        } catch {
          // already gone
        }
      }
      this.sockets.clear();
      return new Response(JSON.stringify({ closed: closing }), { headers: { "content-type": "application/json" } });
    }

    return new Response("not found", { status: 404 });
  }
}
