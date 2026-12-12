import type { Env } from "../env";

/**
 * Media storage. Production runs on Workers KV because R2 needs a payment method on the
 * account and the project rule is no bank card. The R2 path stays supported (and is what a
 * paid setup would use) so switching later is a binding change, not a rewrite.
 *
 * KV limits worth knowing: 25 MB per value, 1 GB free storage, 1,000 writes per day.
 */
export async function putMedia(
  env: Env,
  key: string,
  bytes: Uint8Array,
  mime: string,
  /** Seconds after which the object is gone. Used for status media, which lives 24 hours. */
  ttlSeconds?: number,
): Promise<void> {
  if (env.MEDIA) {
    await env.MEDIA.put(key, bytes, {
      httpMetadata: { contentType: mime },
      ...(ttlSeconds ? { customMetadata: { ttl: String(ttlSeconds) } } : {}),
    });
    return;
  }
  await env.MEDIA_KV.put(key, bytes, {
    metadata: { mime },
    ...(ttlSeconds ? { expirationTtl: ttlSeconds } : {}),
  });
}

export async function getMedia(env: Env, key: string, mime: string): Promise<Response | null> {
  if (env.MEDIA) {
    const object = await env.MEDIA.get(key);
    if (!object) return null;
    return new Response(object.body, {
      headers: {
        "content-type": mime,
        "content-length": String(object.size),
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  }
  const value = await env.MEDIA_KV.get(key, "arrayBuffer");
  if (!value) return null;
  return new Response(value, {
    headers: {
      "content-type": mime,
      "content-length": String(value.byteLength),
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function deleteMedia(env: Env, key: string): Promise<void> {
  if (env.MEDIA) {
    await env.MEDIA.delete(key);
    return;
  }
  await env.MEDIA_KV.delete(key);
}
