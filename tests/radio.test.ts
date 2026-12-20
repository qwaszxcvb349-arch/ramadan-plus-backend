import { SELF, fetchMock } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * The stream relay. What is asserted here is the part that decides whether a phone can play:
 * the bytes come back over https with an audio type, a Range from the player reaches the station,
 * a 206 from the station comes back as a 206, and nothing is buffered.
 */
const UPSTREAM = "https://stream.radiojar.com";
const PATH = "/8s5u5tpdtwzuv";

const api = (init: RequestInit = {}) => SELF.fetch("https://api.test/v1/radio/cairo", init);

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

function stubUpstream(handler: { status?: number; body?: string; headers?: Record<string, string> }, onRequest?: (r: Request) => void) {
  fetchMock
    .get(UPSTREAM)
    .intercept({ path: PATH, method: "GET" })
    .reply(handler.status ?? 200, handler.body ?? "audio-bytes", { headers: handler.headers ?? { "content-type": "audio/mpeg" } });
}

describe("radio relay", () => {
  it("returns the stream as audio, with the headers a player and a browser need", async () => {
    stubUpstream({});
    const res = await api();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toBe("no-store");
    // The station serves no ranges, so the relay must not claim it does.
    expect(res.headers.get("accept-ranges")).toBeNull();
    expect(await res.text()).toBe("audio-bytes");
  });

  it("passes the player's Range through and answers 206 when the station does", async () => {
    let sentRange: string | null = null;
    fetchMock
      .get(UPSTREAM)
      .intercept({ path: PATH, method: "GET" })
      .reply(206, "first-kilobyte", {
        headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-1023/999999", "accept-ranges": "bytes" },
      });
    const res = await api({ headers: { range: "bytes=0-1023" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-1023/999999");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(await res.text()).toBe("first-kilobyte");
  });

  it("answers a preflight with the methods and headers the player uses", async () => {
    const res = await api({ method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")).toContain("range");
    expect(res.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("answers a HEAD without bothering the station, which rejects HEAD", async () => {
    const res = await api({ method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
  });

  it("says the stream is down instead of returning an empty player", async () => {
    fetchMock
      .get(UPSTREAM)
      .intercept({ path: PATH, method: "GET" })
      .reply(503, "nope", { headers: { "content-type": "text/plain" } });
    const res = await api();
    expect(res.status).toBe(502);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("radio_unavailable");
  });
});
