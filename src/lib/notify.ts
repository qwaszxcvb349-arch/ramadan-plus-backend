import type { Context } from "hono";
import type { Env } from "../env";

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
