import { describe, expect, it } from "vitest";
import { api } from "./helpers";

describe("/health names the build that is answering", () => {
  it("reports the commit and the worker version rather than a bare product version", async () => {
    const res = await api("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    // A build with no injected commit says so plainly; it never invents one.
    expect(typeof res.body.commit).toBe("string");
    expect(res.body.commit.length).toBeGreaterThan(0);
    // The binding is absent under vitest, so null is the honest answer here and the field exists.
    expect(res.body).toHaveProperty("worker_version");
  });
});
