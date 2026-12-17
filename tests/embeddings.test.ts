import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import deployConfig from "../wrangler.toml?raw";
import testConfig from "../wrangler.test.toml?raw";
import { cosine, dequantize, fromBase64, quantize, toBase64 } from "../src/lib/embeddings";
import { mergeRanked, searchGrounding } from "../src/lib/grounding";
import { HADITH_4525, QURAN_2_183, seedGrounding } from "./grounding-fixture";

/** A deterministic fake embedding: a unit vector pointing at one axis per text. */
function axisVector(index: number, dims = 1024): Float32Array {
  const vector = new Float32Array(dims);
  vector[index % dims] = 1;
  return vector;
}

async function storeVector(id: string, kind: "quran" | "hadith", vector: Float32Array): Promise<void> {
  const { bytes, scale } = quantize(vector);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO grounding_vectors (id, kind, model, dims, scale, vec) VALUES (?, ?, '@cf/baai/bge-m3', ?, ?, ?)`,
  )
    .bind(id, kind, vector.length, scale, toBase64(bytes))
    .run();
}

beforeAll(async () => {
  await seedGrounding();
});

describe("embedding storage", () => {
  it("survives the int8 round trip with its direction intact", () => {
    const original = new Float32Array(1024);
    for (let i = 0; i < original.length; i++) original[i] = Math.sin(i) * 0.4 + (i % 7) / 10;
    const { bytes, scale } = quantize(original);
    const restored = dequantize(fromBase64(toBase64(bytes)), scale);
    expect(restored.length).toBe(original.length);
    expect(cosine(original, restored)).toBeGreaterThan(0.999);
  });

  it("scores a vector against itself as 1 and against an unrelated axis as 0", () => {
    expect(cosine(axisVector(3), axisVector(3))).toBeCloseTo(1, 6);
    expect(cosine(axisVector(3), axisVector(4))).toBeCloseTo(0, 6);
  });
});

describe("vector ranking", () => {
  it("puts the document whose meaning matches first, even when it ranks lower lexically", async () => {
    // The question shares a word with the verses, but the hadith is what it means.
    await storeVector("q:2:183", "quran", axisVector(500));
    await storeVector("q:2:184", "quran", axisVector(501));
    await storeVector("h:4525", "hadith", axisVector(7));
    const embed = async (text: string) => {
      expect(text).toContain("ناسيا");
      return axisVector(7);
    };
    const result = await searchGrounding(env, "ما حكم من أفطر ناسيا في رمضان؟", { embed });
    expect(result.hadith.map((hit) => hit.id)).toContain("h:4525");
    expect(result.hadith[0]!.id).toBe("h:4525");
    expect(result.hadith[0]!.text).toBe(HADITH_4525);
  });

  it("keeps the fasting verses in front when the question is about fasting while ill", async () => {
    await storeVector("q:2:183", "quran", axisVector(100));
    await storeVector("q:2:184", "quran", axisVector(101));
    const embed = async () => axisVector(100);
    const result = await searchGrounding(env, "ما حكم صيام المريض في رمضان؟", { embed });
    // The verse the question is about stays in front of the model, and keeps its own text.
    expect(result.quran.map((hit) => hit.id)).toContain("q:2:183");
    expect(result.quran.find((hit) => hit.id === "q:2:183")!.text).toBe(QURAN_2_183);
  });

  it("falls back to lexical search, not an error, when the embedding call fails", async () => {
    const embed = async () => {
      throw new Error("neuron allowance spent");
    };
    const result = await searchGrounding(env, "ما حكم صيام المريض في رمضان؟", { embed });
    expect(result.quran.length).toBeGreaterThan(0);
    expect(result.quran.map((hit) => hit.id)).toContain("q:2:183");
  });

  it("falls back to lexical search when no vectors are stored at all", async () => {
    await env.DB.prepare("DELETE FROM grounding_vectors").run();
    const embed = async () => axisVector(7);
    const result = await searchGrounding(env, "ما حكم من أفطر ناسيا في رمضان؟", { embed });
    expect(result.hadith.map((hit) => hit.id)).toContain("h:4525");
  });
});

describe("the mix between the two stages", () => {
  const hit = (id: string) => ({ id });

  it("leads with the index's own picks and fills the rest from both stages by the mix", () => {
    const lexical = ["q:1", "q:2", "q:3", "q:4", "q:5", "q:6", "q:7", "q:8"].map(hit);
    const ranking = {
      hits: ["q:9", "q:10"].map(hit),
      similarity: new Map([
        ["q:1", 0.9],
        ["q:2", 0.5],
        ["q:3", 0.4],
        ["q:4", 0.4],
        ["q:5", 0.4],
        ["q:6", 0.4],
        ["q:9", 0.95],
        ["q:10", 0.94],
      ]),
    };
    const merged = mergeRanked(lexical, ranking, 10).map((entry) => entry.id);
    // The index's first four always lead, in its own order, even when the vector prefers others.
    expect(merged.slice(0, 4)).toEqual(["q:1", "q:2", "q:3", "q:4"]);
    // The vector's finds reach the prompt even though the index ranked them nowhere.
    expect(merged).toEqual(expect.arrayContaining(["q:9", "q:10"]));
    expect(merged).toHaveLength(10);
    // And a source both stages found is not shown twice.
    expect(new Set(merged).size).toBe(merged.length);
  });

  it("returns the lexical ranking untouched when the vector has nothing to add", () => {
    const lexical = ["q:1", "q:2"].map(hit);
    const merged = mergeRanked(lexical, { hits: [], similarity: new Map() }, 8).map((entry) => entry.id);
    expect(merged).toEqual(["q:1", "q:2"]);
  });
});

describe("deployment configuration", () => {
  it("keeps the test config identical to the deploy config apart from the AI binding", () => {
    const deploy = deployConfig;
    const test = testConfig;
    const strip = (text: string) =>
      text
        .split("\n")
        .filter((line) => !/^\s*\[ai\]\s*$/.test(line) && !/^binding = "AI"\s*$/.test(line))
        .filter((line) => !line.startsWith("# Counters in D1 in the tests"))
        .filter((line) => !line.startsWith("# kept there would read"))
        .filter((line) => !line.startsWith('RATE_LIMIT_STORE = "d1"'))
        // The test environment sets an admin key so the routes can be exercised; production holds
        // it as a Worker secret and leaves the variable empty.
        .filter((line) => !line.startsWith("TEST_ACCOUNT_SECRET = "))
        // The tests run the phone flow; the deploy config keeps it closed until a sender exists.
        .filter((line) => !line.startsWith("PHONE_SIGNIN = "))
        .filter((line) => !line.startsWith("# Generated from wrangler.toml") && !line.startsWith("# external AI worker"))
        .filter((line) => !line.startsWith("# call fails rather than billing") && !line.startsWith("# Workers AI, used only"))
        .filter((line) => !line.startsWith("# tests/config.test.ts fails"))
        .map((line) => line.trimEnd())
        .filter((line) => line !== "")
        .join("\n");
    expect(strip(test)).toBe(strip(deploy));
  });
});
