import type { TtsSpeakResult } from "@openclaw/gateway-protocol";
import { alawByteToLinear, mulawToLinear } from "../../../src/shared/g711.js";
import { base64ToBytes } from "./bytes-base64.ts";

export { chunkText } from "../../../packages/markdown-core/src/chunk-text.js";

export function speechPlaybackBlob(result: TtsSpeakResult): Blob {
  const bytes = base64ToBytes(result.audioBase64);
  const raw =
    result.provider === "elevenlabs" &&
    /^(pcm|ulaw|alaw)_([1-9]\d{3,5})$/.exec(result.outputFormat?.toLowerCase() ?? "");
  if (!raw) {
    return new Blob([bytes], { type: result.mimeType });
  }

  // Give the primed audio element mono S16LE WAV, independent of browser G.711 support.
  const [, encoding, rate] = raw;
  let pcm = bytes;
  if (encoding !== "pcm") {
    const decode = encoding === "ulaw" ? mulawToLinear : alawByteToLinear;
    pcm = new Uint8Array(bytes.length * 2);
    const samples = new DataView(pcm.buffer);
    bytes.forEach((value, index) => samples.setInt16(index * 2, decode(value), true));
  }
  const sampleRate = Number(rate);
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const ascii = new TextEncoder();
  header.set(ascii.encode("RIFF"), 0);
  view.setUint32(4, 36 + pcm.length, true);
  header.set(ascii.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  header.set(ascii.encode("data"), 36);
  view.setUint32(40, pcm.length, true);
  return new Blob([header, pcm], { type: "audio/wav" });
}
