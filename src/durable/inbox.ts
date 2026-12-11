/**
 * One Inbox per user. It holds that user's live WebSockets and is the only place a realtime
 * event is delivered from. Nothing is stored here: the database is the record, and a client
 * that misses an event catches up over REST.
 */
export class Inbox implements DurableObject {
  private sockets = new Set<WebSocket>();

  constructor(private state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if (request.headers.get("upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]] as [WebSocket, WebSocket];
      server.accept();
      this.sockets.add(server);
      server.addEventListener("close", () => this.sockets.delete(server));
      server.addEventListener("error", () => this.sockets.delete(server));
      server.addEventListener("message", (event) => {
        // Only ping is handled here; every write goes through the REST API.
        if (typeof event.data === "string" && event.data.includes('"ping"')) {
          try {
            server.send(JSON.stringify({ event: "pong", data: {} }));
          } catch {
            this.sockets.delete(server);
          }
        }
      });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/notify" && request.method === "POST") {
      const body = (await request.json()) as { event: string; data: unknown };
      this.broadcast(body.event, body.data);
      return new Response(JSON.stringify({ delivered: this.sockets.size }), {
        headers: { "content-type": "application/json" },
      });
    }

    // The account is gone: close the sockets rather than leave a live channel to an account that
    // can no longer write anything.
    if (url.pathname === "/close" && request.method === "POST") {
      const closing = this.sockets.size;
      for (const socket of [...this.sockets]) {
        try {
          socket.close(1000, "account deleted");
        } catch {
          // already gone
        }
        this.sockets.delete(socket);
      }
      return new Response(JSON.stringify({ closed: closing }), {
        headers: { "content-type": "application/json" },
      });
    }

    if (url.pathname === "/count") {
      return new Response(JSON.stringify({ sockets: this.sockets.size }), {
        headers: { "content-type": "application/json" },
      });
    }

    return new Response("not found", { status: 404 });
  }

  broadcast(event: string, data: unknown) {
    const payload = JSON.stringify({ event, data });
    for (const socket of [...this.sockets]) {
      try {
        socket.send(payload);
      } catch {
        this.sockets.delete(socket);
      }
    }
  }
}
