import { Hono } from "hono";
import type { App } from "../types";

/**
 * The Qur'an radio stream, relayed through the worker.
 *
 * Why this exists: the stream answers https with a 302 to a plain-http host
 * (`http://n02.radiojar.com/...`). A WebView refuses to load that inside an https page - mixed
 * content - so the player never starts. The worker is https on both sides: it follows the redirect
 * on the server and hands the bytes back over a secure connection, so the page never sees the
 * http hop.
 *
 * What it is not: a general proxy. The upstream is a constant here, there is no url parameter, and
 * a caller cannot make this endpoint fetch anything but this station.
 */
const STREAM_URL = "https://stream.radiojar.com/8s5u5tpdtwzuv";

/**
 * Some station servers answer a HEAD with 404 and only speak GET. That is not an error worth
 * passing on: a player checking whether the stream exists deserves a yes, because it does.
 */
const HEADERS = {
  "content-type": "audio/mpeg",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,HEAD,OPTIONS",
  "access-control-allow-headers": "range,content-type",
  "access-control-expose-headers": "content-length,content-range,accept-ranges",
} as const;

const radio = new Hono<App>();

radio.options("/radio/cairo", (c) => new Response(null, { status: 204, headers: HEADERS }));

radio.on(["GET", "HEAD"], "/radio/cairo", async (c) => {
  if (c.req.method === "HEAD") {
    // Answered here rather than upstream: the station rejects HEAD, and a HEAD is a question about
    // the resource, not a request for it. `none` is explicit because the edge adds `bytes` to a
    // bodyless response on its own, and a player that believes it will try to seek a stream that
    // cannot be seeked.
    return new Response(null, { status: 200, headers: { ...HEADERS, "accept-ranges": "none" } });
  }

  const range = c.req.header("range");
  const headers: Record<string, string> = {
    // A player identifies itself and some stations refuse a request without one.
    "user-agent": c.req.header("user-agent") ?? "RAMADAN+/1.0",
    accept: "audio/mpeg, audio/*;q=0.9, */*;q=0.8",
  };
  if (range) headers.range = range;

  let upstream: Response;
  try {
    upstream = await fetch(STREAM_URL, { headers, redirect: "follow" });
  } catch (error) {
    console.warn(JSON.stringify({ event: "radio_upstream_failed", failure: String((error as Error)?.message ?? error).slice(0, 160) }));
    return c.json({ error: { code: "radio_unavailable", message: "The stream is not reachable right now." } }, 502);
  }

  if (!upstream.ok && upstream.status !== 206) {
    console.warn(JSON.stringify({ event: "radio_upstream_status", status: upstream.status }));
    return c.json({ error: { code: "radio_unavailable", message: "The stream is not reachable right now." } }, 502);
  }

  // Everything the player needs to know about ranges comes from the upstream, passed through
  // untouched - including the absence of `accept-ranges`. Measured: the station serves no ranges
  // at all, so advertising them would send a player into a seek it cannot complete.
  const responseHeaders = new Headers(HEADERS);
  for (const name of ["content-type", "content-range", "accept-ranges", "content-length"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }

  // The body is streamed, never buffered: this is a live stream with no end, and a worker that
  // collects it in memory would hold a request open until the runtime killed it.
  return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers: responseHeaders });
});

export default radio;
