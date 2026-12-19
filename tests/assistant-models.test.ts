import { describe, expect, it } from "vitest";
import {
  aiReplyToAnswer,
  claimsReligiousSource,
  decidePath,
  kindOf,
  looksReligious,
  shortlistOf,
  workersAiModels,
} from "../src/routes/assistant";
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

describe("aiReplyToAnswer", () => {
  it("accepts the object shape the binding returns", () => {
    expect(aiReplyToAnswer({ answer: "نعم", cites: ["f:1"], insufficient: false })).toEqual({
      answer: "نعم",
      cites: ["f:1"],
      insufficient: false,
    });
  });

  it("accepts chat-completions text with a fenced code block", () => {
    const reply = '```json\n{"answer":"نعم","cites":["f:1"],"insufficient":false}\n```';
    expect((aiReplyToAnswer(reply) as any).answer).toBe("نعم");
  });

  it("rejects prose that is not JSON, so the next model gets a turn", () => {
    expect(aiReplyToAnswer("حكم صيام المريض: يفطر ويقضي.")).toBeNull();
  });

  it("rejects JSON without an answer", () => {
    expect(aiReplyToAnswer('{"cites":["f:1"]}')).toBeNull();
  });

  it("rejects an empty reply", () => {
    expect(aiReplyToAnswer("")).toBeNull();
    expect(aiReplyToAnswer(null)).toBeNull();
  });
});

describe("question routing", () => {
  it("reads a plainly religious question as religious", () => {
    for (const q of ["ما حكم صيام المسافر؟", "ما هو أفضل وقت للسحور؟", "كم عدد آيات سورة البقرة؟", "هل يجوز الدعاء بعد الصلاة؟"]) {
      expect(looksReligious(q)).toBe(true);
    }
  });

  it("does not force a general question down the sourced path", () => {
    for (const q of ["ايه عاصمة مصر؟", "ما هي عاصمة فرنسا؟", "كيف أتعلم الكوتلن؟", "كم عدد سكان القاهرة؟"]) {
      expect(looksReligious(q)).toBe(false);
    }
  });

  it("refuses a religious question with nothing retrieved instead of answering it generally", () => {
    expect(decidePath(0, true)).toBe("decline_no_source");
  });

  it("asks a general question with nothing retrieved", () => {
    expect(decidePath(0, false)).toBe("ask_general");
  });

  it("asks down the sourced path whenever retrieval found anything", () => {
    expect(decidePath(3, false)).toBe("ask_religious");
    expect(decidePath(1, true)).toBe("ask_religious");
  });

  it("recognises an answer that claims a religious source", () => {
    expect(claimsReligiousSource("قال النبي ﷺ كذا")).toBe(true);
    expect(claimsReligiousSource("رواه البخاري")).toBe(true);
    expect(claimsReligiousSource("ذكر المصدر أن المسافر يفطر")).toBe(true);
    expect(claimsReligiousSource("راجع سورة البقرة")).toBe(true);
    expect(claimsReligiousSource("القاهرة هي عاصمة مصر.")).toBe(false);
  });

  it("reads the model's kind only when it is one of the two", () => {
    expect(kindOf({ kind: "general" })).toBe("general");
    expect(kindOf({ kind: "RELIGIOUS" })).toBe("religious");
    expect(kindOf({ kind: "other" })).toBeNull();
    expect(kindOf({})).toBeNull();
    expect(kindOf(null)).toBeNull();
  });
});

describe("shortlistOf", () => {
  const src = (id: string, type: string) => ({ id, type }) as never;
  it("leaves the ranking alone when a verse is already in it", () => {
    const list = [src("f:1", "fiqh"), src("q:2:187", "quran"), src("f:2", "fiqh")];
    expect(shortlistOf(list, 3).map((s: any) => s.id)).toEqual(["f:1", "q:2:187", "f:2"]);
  });

  it("reserves the last slot for a verse the ranking pushed out", () => {
    const list = [src("f:1", "fiqh"), src("f:2", "fiqh"), src("f:3", "fiqh"), src("q:2:187", "quran")];
    const picked = shortlistOf(list, 3).map((s: any) => s.id);
    expect(picked).toEqual(["f:1", "f:2", "q:2:187"]);
  });

  it("does nothing when no verse was retrieved", () => {
    const list = [src("f:1", "fiqh"), src("f:2", "fiqh")];
    expect(shortlistOf(list, 3).map((s: any) => s.id)).toEqual(["f:1", "f:2"]);
  });
});
