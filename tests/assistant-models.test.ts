import { describe, expect, it } from "vitest";
import { workersAiModels } from "../src/routes/assistant";
import type { Env } from "../src/env";

const envWith = (model?: string) => ({ ASSISTANT_AI_MODEL: model }) as unknown as Env;

describe("workersAiModels", () => {
  it("uses the measured model first when nothing is configured", () => {
    expect(workersAiModels(envWith(undefined))[0]).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  });

  it("puts a configured model ahead of the defaults", () => {
    expect(workersAiModels(envWith("@cf/meta/llama-4-scout-17b-16e-instruct"))[0]).toBe(
      "@cf/meta/llama-4-scout-17b-16e-instruct",
    );
  });

  it("keeps a second model behind the first, so one retirement is not the whole fallback", () => {
    expect(workersAiModels(envWith(undefined)).length).toBeGreaterThan(1);
  });

  it("never repeats a model", () => {
    const models = workersAiModels(envWith("@cf/meta/llama-3.3-70b-instruct-fp8-fast"));
    expect(new Set(models).size).toBe(models.length);
  });

  it("treats an empty or blank setting as unset", () => {
    expect(workersAiModels(envWith("   "))).toEqual(workersAiModels(envWith(undefined)));
  });
});
