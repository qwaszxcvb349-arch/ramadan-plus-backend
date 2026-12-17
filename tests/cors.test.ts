import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const APP = "https://ramadan-plus.hmoo-al.king.workers.dev";
const api = (path: string, init: RequestInit = {}) => SELF.fetch(`https://api.test/v1${path}`, init);

describe("CORS for the app's own origin", () => {
  it("answers a preflight from the app, with the headers a browser needs", async () => {
    const res = await api("/sync", {
      method: "OPTIONS",
      headers: {
        origin: APP,
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(APP);
    expect(res.headers.get("access-control-allow-methods")).toContain("PATCH");
    expect(res.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(res.headers.get("vary")).toBe("Origin");
  });

  it("puts the origin on a real answer too, not only on the preflight", async () => {
    const res = await api("/health", { headers: { origin: APP } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(APP);
  });

  it("does not invite a site nobody named", async () => {
    const res = await api("/health", { headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
