import { SELF } from "cloudflare:test";

let ipCounter = 0;
export function freshIp(): string {
  ipCounter += 1;
  return `10.${Math.floor(ipCounter / 65025) % 255}.${Math.floor(ipCounter / 255) % 255}.${ipCounter % 255}`;
}

export interface ApiResult {
  status: number;
  body: any;
}

export async function api(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    ip?: string;
    form?: FormData;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers["authorization"] = `Bearer ${options.token}`;
  headers["cf-connecting-ip"] = options.ip ?? freshIp();
  let body: BodyInit | undefined;
  if (options.form) {
    body = options.form;
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await SELF.fetch(`https://api.test/v1${path}`, {
    method: options.method ?? (body ? "POST" : "GET"),
    headers,
    body,
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

export interface TestUser {
  id: string;
  token: string;
  refresh: string;
  deviceId: string;
  ip: string;
}

export async function newUser(name = "مستخدم"): Promise<TestUser> {
  const ip = freshIp();
  const deviceId = `device-${Math.random().toString(36).slice(2)}`;
  const res = await api("/auth/anonymous", { body: { device_id: deviceId, platform: "android" }, ip });
  if (res.status !== 201) throw new Error(`anonymous auth failed: ${res.status} ${JSON.stringify(res.body)}`);
  const token = res.body.tokens.access_token as string;
  await api("/me", { method: "PATCH", token, body: { display_name: name }, ip });
  return { id: res.body.user.id, token, refresh: res.body.tokens.refresh_token, deviceId, ip };
}

export async function befriend(a: TestUser, b: TestUser): Promise<{ conversationId: string }> {
  const request = await api("/friends/requests", { token: a.token, body: { user_id: b.id } });
  if (request.status !== 201) throw new Error(`friend request failed: ${JSON.stringify(request.body)}`);
  const accepted = await api(`/friends/requests/${request.body.id}/accept`, { method: "POST", token: b.token, body: {} });
  if (accepted.status !== 200) throw new Error(`accept failed: ${JSON.stringify(accepted.body)}`);
  return { conversationId: accepted.body.conversation_id };
}

export async function setUsername(user: TestUser, username: string): Promise<void> {
  const res = await api("/me/username", { method: "PUT", token: user.token, body: { username } });
  if (res.status !== 200) throw new Error(`username failed: ${JSON.stringify(res.body)}`);
}

/** A private group with the owner and the given members, each befriended and invited. */
export async function makeGroup(
  owner: TestUser,
  members: TestUser[],
  name = "مجموعة",
): Promise<{ groupId: string; conversationId: string }> {
  const created = await api("/groups", { token: owner.token, body: { name, visibility: "private" } });
  if (created.status !== 201) throw new Error(`group create failed: ${created.status} ${JSON.stringify(created.body)}`);
  const groupId = created.body.id as string;
  for (const member of members) {
    await befriend(owner, member);
    const invite = await api(`/groups/${groupId}/invites`, { token: owner.token, body: { user_ids: [member.id] } });
    if (invite.status !== 201) throw new Error(`invite failed: ${invite.status} ${JSON.stringify(invite.body)}`);
    const accepted = await api(`/groups/invites/${invite.body.created[0]}/accept`, {
      method: "POST",
      token: member.token,
      body: {},
    });
    if (accepted.status !== 200) throw new Error(`invite accept failed: ${accepted.status}`);
  }
  return { groupId, conversationId: created.body.conversation_id as string };
}
