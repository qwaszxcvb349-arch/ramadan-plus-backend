import { describe, expect, it } from "vitest";
import { containerTracks, sniffMime } from "../src/routes/media";
import { api, befriend, newUser } from "./helpers";

/** A box: 4-byte size, 4-byte type, payload. */
function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const size = out.length;
  out[0] = (size >>> 24) & 0xff;
  out[1] = (size >>> 16) & 0xff;
  out[2] = (size >>> 8) & 0xff;
  out[3] = size & 0xff;
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function ftyp(brand: string): Uint8Array {
  return box("ftyp", new TextEncoder().encode(brand + "\u0000\u0000\u0002\u0000isomiso2"));
}

function hdlr(handler: string): Uint8Array {
  // size 'hdlr' version+flags pre_defined handler_type + reserved
  const payload = new Uint8Array(4 + 4 + 4 + 4 + 12);
  payload.set(new TextEncoder().encode(handler), 8);
  return box("hdlr", payload);
}

function mediaFile(brand: string, handlers: string[]): Uint8Array {
  const parts = [ftyp(brand), box("moov", new Uint8Array(0))];
  const tracks = handlers.map((h) => box("trak", box("mdia", hdlr(h))));
  const all = [parts[0] as Uint8Array, ...tracks, box("mdat", new TextEncoder().encode("data"))];
  const total = all.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function heic(): Uint8Array {
  return ftyp("heic");
}

async function upload(token: string, kind: string, bytes: Uint8Array, type: string) {
  const form = new FormData();
  form.append("kind", kind);
  form.append("file", new File([bytes], `file-${kind}`, { type }));
  return api("/media", { token, form });
}

describe("what a phone actually records", () => {
  it("reads a voice note in an MP4 container as audio, whatever brand wrote it", () => {
    // Android's recorder writes mp42; iOS writes M4A. Both hold only a sound track.
    expect(containerTracks(mediaFile("mp42", ["soun"]))).toEqual({ video: false, audio: true });
    expect(sniffMime(mediaFile("mp42", ["soun"]))).toBe("audio/mp4");
    expect(sniffMime(mediaFile("M4A ", ["soun"]))).toBe("audio/mp4");
    // A real video track is still video, even when the file claims to be audio.
    expect(sniffMime(mediaFile("mp42", ["vide", "soun"]))).toBe("video/mp4");
    expect(sniffMime(mediaFile("M4A ", ["vide"]))).toBe("video/mp4");
  });

  it("recognises what an iPhone camera sends", () => {
    expect(sniffMime(heic())).toBe("image/heic");
    expect(sniffMime(ftyp("mif1"))).toBe("image/heif");
  });

  it("takes an m4a voice note, a HEIC photo, and refuses an executable with an Arabic sentence", async () => {
    const user = await newUser("رافع");
    const voice = await upload(user.token, "voice", mediaFile("mp42", ["soun"]), "video/mp4");
    expect(voice.status).toBe(201);
    expect(voice.body.mime_type).toBe("audio/mp4");

    const photo = await upload(user.token, "image", heic(), "image/heic");
    expect(photo.status).toBe(201);
    expect(photo.body.mime_type).toBe("image/heic");

    // An executable is refused, and the sentence is Arabic rather than a mime name.
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    const refused = await upload(user.token, "image", exe, "image/jpeg");
    expect(refused.status).toBe(415);
    expect(refused.body.error.message).toMatch(/[\u0600-\u06FF]/);
    expect(refused.body.error.message).not.toMatch(/image\//);

    // A video with a picture in it is refused for voice, and says why in Arabic.
    const video = await upload(user.token, "voice", mediaFile("mp42", ["vide", "soun"]), "video/mp4");
    expect(video.status).toBe(415);
    expect(video.body.error.message).toMatch(/فيديو/);
  });

  it("keeps the limits the app is told, in one place", async () => {
    const config = await api("/config");
    expect(config.body.max_media_bytes.image).toBe(8388608);
    expect(config.body.max_media_bytes.voice).toBe(5242880);
    expect(config.body.media_quota.items).toBe(200);
    expect(config.body.media_types.voice).toContain("audio/mp4");
    expect(config.body.media_types.image).toContain("image/heic");
  });
});
