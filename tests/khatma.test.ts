import { describe, expect, it } from "vitest";
import { api, makeGroup, newUser } from "./helpers";

async function group(extra = 2) {
  const owner = await newUser("صاحب المجموعة");
  const members = [];
  for (let i = 0; i < extra; i += 1) members.push(await newUser(`عضو ${i + 1}`));
  const { groupId } = await makeGroup(owner, members);
  return { owner, members, groupId };
}

describe("the group khatma", () => {
  it("has no plan until one is drawn, and says so", async () => {
    const { owner, groupId } = await group();
    const before = await api(`/groups/${groupId}/khatma`, { token: owner.token });
    expect(before.status).toBe(404);
  });

  it("splits 604 pages evenly, the last member carrying the remainder", async () => {
    const { owner, members, groupId } = await group(2);
    const created = await api(`/groups/${groupId}/khatma`, { method: "PUT", token: owner.token });
    expect(created.status).toBe(201);
    expect(created.body.pages_total).toBe(604);
    const dist = created.body.distribution;
    expect(dist).toHaveLength(3);
    // 604 / 3 = 201 each, and the last one takes the 202nd page that is left over.
    expect(dist.map((d: any) => d.to_page - d.from_page + 1)).toEqual([201, 201, 202]);
    expect(dist[0].from_page).toBe(1);
    expect(dist[2].to_page).toBe(604);
    // Every page belongs to exactly one person.
    expect(dist.reduce((n: number, d: any) => n + (d.to_page - d.from_page + 1), 0)).toBe(604);
    expect(created.body.my_range).toEqual({ from: 1, to: 201 });
    expect(created.body.day).toMatchObject({ read: 0 });
    expect(created.body.day.target).toBeGreaterThan(0);
    expect(members.length).toBe(2);
  });

  it("records pages as read, counts a retry once, and never passes the share", async () => {
    const { owner, members, groupId } = await group(1);
    await api(`/groups/${groupId}/khatma`, { method: "PUT", token: owner.token });
    const member = members[0]!;

    const first = await api(`/groups/${groupId}/khatma/read`, {
      token: member.token,
      body: { pages: 5, client_id: "khatma-read-0001" },
    });
    expect(first.status).toBe(200);
    const mine = (b: any) => b.distribution.find((d: any) => d.user_id === member.id);
    expect(mine(first.body).read_pages).toBe(5);
    expect(first.body.day.read).toBe(5);

    // The same client_id again is the same five pages, not ten.
    const retry = await api(`/groups/${groupId}/khatma/read`, {
      token: member.token,
      body: { pages: 5, client_id: "khatma-read-0001" },
    });
    expect(retry.status).toBe(200);
    expect(mine(retry.body).read_pages).toBe(5);
    expect(retry.body.day.read).toBe(5);

    // Asking for more than the share holds lands only what is left, and marks the share finished.
    const over = await api(`/groups/${groupId}/khatma/read`, {
      token: member.token,
      body: { pages: 604 },
    });
    expect(over.status).toBe(200);
    const share = mine(over.body);
    expect(share.read_pages).toBe(share.to_page - share.from_page + 1);
    expect(share.done_at).not.toBeNull();
    // Only this member read, so the group total is their share - not the whole book.
    expect(over.body.pages_read).toBe(share.to_page - share.from_page + 1);
    expect(over.body.day.target).toBe(0);
  });

  it("lets a member move only their own share, and the owner redistribute", async () => {
    const { owner, members, groupId } = await group(1);
    await api(`/groups/${groupId}/khatma`, { method: "PUT", token: owner.token });
    const member = members[0]!;

    const theirs = await api(`/groups/${groupId}/khatma`, {
      method: "PUT",
      token: member.token,
      body: { assignments: [{ user_id: member.id, from_page: 300, to_page: 400 }] },
    });
    expect(theirs.status).toBe(200);
    expect(theirs.body.my_range).toEqual({ from: 300, to: 400 });

    const someoneElse = await api(`/groups/${groupId}/khatma`, {
      method: "PUT",
      token: member.token,
      body: { assignments: [{ user_id: owner.id, from_page: 1, to_page: 10 }] },
    });
    expect(someoneElse.status).toBe(403);

    const wholeThing = await api(`/groups/${groupId}/khatma`, { method: "PUT", token: member.token });
    expect(wholeThing.status).toBe(403);

    // The owner can draw it again, and the plan stays one plan with the same id.
    const redistributed = await api(`/groups/${groupId}/khatma`, { method: "PUT", token: owner.token });
    expect(redistributed.status).toBe(200);
    expect(redistributed.body.id).toBe(theirs.body.id);
    expect(redistributed.body.my_range).toEqual({ from: 1, to: 302 });
  });

  it("refuses overlapping shares", async () => {
    const { owner, members, groupId } = await group(1);
    const member = members[0]!;
    const overlap = await api(`/groups/${groupId}/khatma`, {
      method: "PUT",
      token: owner.token,
      body: {
        assignments: [
          { user_id: owner.id, from_page: 1, to_page: 400 },
          { user_id: member.id, from_page: 300, to_page: 604 },
        ],
      },
    });
    expect(overlap.status).toBe(400);
  });

  it("is closed to somebody outside the group", async () => {
    const { owner, groupId } = await group(0);
    const outsider = await newUser("غريب");
    await api(`/groups/${groupId}/khatma`, { method: "PUT", token: owner.token });
    const peek = await api(`/groups/${groupId}/khatma`, { token: outsider.token });
    expect(peek.status).toBe(404);
  });

  it("shows each member's points and level", async () => {
    const { owner, members, groupId } = await group(1);
    const listed = await api(`/groups/${groupId}/members`, { token: owner.token });
    expect(listed.status).toBe(200);
    const row = listed.body.items.find((m: any) => m.user_id === members[0]!.id);
    expect(typeof row.points).toBe("number");
    expect(row.level).toBeGreaterThanOrEqual(1);
    expect(typeof row.level_name_ar).toBe("string");
  });
});
