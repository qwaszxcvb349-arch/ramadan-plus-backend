import { describe, expect, it } from "vitest";
import { api, newUser } from "./helpers";

/**
 * Rewards against the real service: a real D1, real routes, real JSON.
 *
 * Nothing here reaches into the database to plant a row and then asserts the row exists. Every
 * test drives the API the app drives, and reads the answer the app reads.
 */

async function earn(userToken: string, kind: string, sourceId: string) {
  return api("/points/events", { token: userToken, body: { kind, source_id: sourceId } });
}

describe("rewards: badges, titles, frames, certificates", () => {
  it("gives a fresh account only the rewards whose rule is 'none'", async () => {
    const user = await newUser("أ");
    const view = await api("/me/rewards", { token: user.token });

    expect(view.status).toBe(200);
    expect(view.body.points.balance).toBe(0);
    expect(view.body.points.level).toBe(1);

    // The catalogue is complete on the server, earned or not: the app draws the locked ones too.
    expect(view.body.badges.length).toBe(8);
    expect(view.body.titles.length).toBe(6);
    expect(view.body.frames.length).toBe(5);

    const earnedTitles = view.body.titles.filter((t: any) => t.earned_at);
    expect(earnedTitles.map((t: any) => t.id)).toEqual(["title_beginner"]);
    const earnedFrames = view.body.frames.filter((f: any) => f.earned_at);
    expect(earnedFrames.map((f: any) => f.id)).toEqual(["frame_plain"]);
    expect(view.body.badges.every((b: any) => b.earned_at === null)).toBe(true);
    expect(view.body.certificates).toEqual([]);
    expect(view.body.counts.badges_earned).toBe(0);
  });

  it("grants the badge, the title and the frame a points total earns, once", async () => {
    const user = await newUser("أ");
    // 300 points is exactly the title_reader rule and past the frame_crescent (100) rule.
    for (let page = 1; page <= 60; page++) {
      await earn(user.token, "quran_page", `page:${page}`);
    }
    const view = await api("/me/rewards", { token: user.token });
    expect(view.body.points.balance).toBe(300);

    const badge = view.body.badges.find((b: any) => b.id === "points_100");
    expect(badge?.earned_at).toBeTruthy();
    const title = view.body.titles.find((t: any) => t.id === "title_reader");
    expect(title?.earned_at).toBeTruthy();
    const frame = view.body.frames.find((f: any) => f.id === "frame_crescent");
    expect(frame?.earned_at).toBeTruthy();

    // Reading the view again does not re-issue anything: earned_at keeps its first value.
    const again = await api("/me/rewards", { token: user.token });
    expect(again.body.titles.find((t: any) => t.id === "title_reader").earned_at).toBe(title.earned_at);
    expect(again.body.counts.titles_earned).toBe(view.body.counts.titles_earned);
  });

  it("issues the Fajr 30 certificate once, when the thirtieth day is recorded", async () => {
    const user = await newUser("أ");
    for (let day = 1; day <= 30; day++) {
      const date = `2026-11-${String(day).padStart(2, "0")}`;
      const recorded = await api("/fajr/records", { token: user.token, body: { date } });
      expect(recorded.status).toBe(201);
    }
    const view = await api("/me/rewards", { token: user.token });
    const certificates = view.body.certificates.filter((c: any) => c.type === "fajr_30");
    expect(certificates.length).toBe(1);
    expect(certificates[0].title_ar).toBe("شهادة رجال الفجر ٣٠ يومًا");
    expect(certificates[0].serial.startsWith("FJ30-")).toBe(true);

    // A second read cannot issue it twice.
    const again = await api("/me/rewards", { token: user.token });
    expect(again.body.certificates.filter((c: any) => c.type === "fajr_30").length).toBe(1);
  });

  it("keeps one person's titles and certificates out of another's view", async () => {
    const earner = await newUser("أ");
    const other = await newUser("ب");
    for (let page = 1; page <= 20; page++) {
      await earn(earner.token, "quran_page", `page:${page}`);
    }
    const view = await api("/me/rewards", { token: other.token });
    expect(view.body.points.balance).toBe(0);
    expect(view.body.badges.every((b: any) => b.earned_at === null)).toBe(true);
    expect(view.body.titles.filter((t: any) => t.earned_at).map((t: any) => t.id)).toEqual(["title_beginner"]);
  });

  it("sets the title and frame a person chose, and refuses one they have not earned", async () => {
    const user = await newUser("أ");
    const chosen = await api("/me/rewards", {
      method: "PUT",
      token: user.token,
      body: { title_id: "title_beginner", frame_id: "frame_plain" },
    });
    expect(chosen.status).toBe(200);
    expect(chosen.body.selected).toEqual({ title_id: "title_beginner", frame_id: "frame_plain" });

    const refused = await api("/me/rewards", {
      method: "PUT",
      token: user.token,
      body: { title_id: "title_summit" },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("forbidden");

    // The refusal changed nothing.
    const after = await api("/me/rewards", { token: user.token });
    expect(after.body.selected.title_id).toBe("title_beginner");

    // Null clears the choice without taking the reward away.
    const cleared = await api("/me/rewards", { method: "PUT", token: user.token, body: { title_id: null } });
    expect(cleared.body.selected).toEqual({ title_id: null, frame_id: "frame_plain" });
    expect(cleared.body.titles.find((t: any) => t.id === "title_beginner").earned_at).toBeTruthy();
  });

  it("answers a locked title with 403 rather than a rule the app could fake", async () => {
    const user = await newUser("أ");
    const view = await api("/me/rewards", { token: user.token });
    const locked = view.body.titles.find((t: any) => t.earned_at === null);
    expect(locked).toBeTruthy();
    const attempt = await api("/me/rewards", {
      method: "PUT",
      token: user.token,
      body: { title_id: locked.id },
    });
    expect(attempt.status).toBe(403);
  });
});
