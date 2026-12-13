import type { Context } from "hono";
import type { Env } from "../env";

/**
 * Push one realtime event without a request context, for the cron and other non-request work.
 * Same delivery as notify(); there is simply nothing to hand the waitUntil to.
 */
export async function notifyUsers(env: Env, userIds: string[], event: string, data: unknown): Promise<void> {
  const unique = [...new Set(userIds)];
  await Promise.all(
    unique.map(async (userId) => {
      try {
        const stub = env.INBOX.get(env.INBOX.idFromName(userId));
        await stub.fetch("https://inbox/notify", {
          method: "POST",
          body: JSON.stringify({ event, data }),
        });
      } catch {
        // A missing socket is normal; the client catches up over REST.
      }
    }),
  );
}

/** Push one realtime event to a set of users. Fire-and-forget: the REST response never waits on it. */
export function notify(
  c: Context<any>,
  env: Env,
  userIds: string[],
  event: string,
  data: unknown,
): void {
  const unique = [...new Set(userIds)];
  const work = Promise.all(
    unique.map(async (userId) => {
      try {
        const stub = env.INBOX.get(env.INBOX.idFromName(userId));
        await stub.fetch("https://inbox/notify", {
          method: "POST",
          body: JSON.stringify({ event, data }),
        });
      } catch {
        // A missing socket is normal; the client catches up over REST.
      }
    }),
  );
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    void work;
  }
}
