/**
 * Embeddings, from Workers AI's bge-m3 (1,024 dimensions, multilingual, so Arabic is not an
 * afterthought). The vectors are stored int8 with a per-vector scale: a kilobyte a row instead of
 * four, and the ordering it produces is the same for our purpose.
 *
 * Everything here degrades: if the binding is missing, the call fails, or the day's free Neurons
 * are spent, the caller falls back to lexical search and the assistant keeps answering.
 */
import type { Env } from "../env";

export const EMBED_MODEL = "@cf/baai/bge-m3";
export const EMBED_DIMS = 1024;

export type EmbedFn = (text: string) => Promise<Float32Array>;

/** The real embedder, or null when this deployment has no AI binding. */
export function aiEmbedder(env: Env): EmbedFn | null {
  const ai = env.AI;
  if (!ai) return null;
  return async (text: string) => {
    const response: any = await ai.run(EMBED_MODEL, { text: [text] });
    const vector = response?.data?.[0];
    if (!Array.isArray(vector) || vector.length !== EMBED_DIMS) {
      throw new Error(`unexpected embedding shape: ${Array.isArray(vector) ? vector.length : typeof vector}`);
    }
    return Float32Array.from(vector);
  };
}

export function quantize(vector: Float32Array): { bytes: Uint8Array; scale: number } {
  let max = 0;
  for (const value of vector) max = Math.max(max, Math.abs(value));
  const scale = max > 0 ? max / 127 : 1;
  const bytes = new Uint8Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    const clamped = Math.max(-127, Math.min(127, Math.round(vector[i]! / scale)));
    bytes[i] = clamped & 0xff;
  }
  return { bytes, scale };
}

export function dequantize(bytes: Uint8Array, scale: number): Float32Array {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    const value = bytes[i]!;
    out[i] = (value > 127 ? value - 256 : value) * scale;
  }
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
