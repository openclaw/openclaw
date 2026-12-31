import type { TtsSpeakResult } from "@openclaw/gateway-protocol";
import { alawByteToLinear, mulawToLinear } from "../../../src/shared/g711.js";
import { base64ToBytes } from "./bytes-base64.ts";
import { pcm16Wav } from "./pcm-wav.ts";

export function speechPlaybackBlob(result: TtsSpeakResult): Blob {
  const bytes = base64ToBytes(result.audioBase64);
  const raw =
    result.provider === "elevenlabs" &&
    /^(pcm|ulaw|alaw)_([1-9]\d{3,5})$/.exec(result.outputFormat?.toLowerCase() ?? "");
  if (!raw) {
    return new Blob([bytes], { type: result.mimeType });
  }

  const [, encoding, rate] = raw;
  let pcm = bytes;
  if (encoding !== "pcm") {
    const decode = encoding === "ulaw" ? mulawToLinear : alawByteToLinear;
    pcm = new Uint8Array(bytes.length * 2);
    const samples = new DataView(pcm.buffer);
    bytes.forEach((value, index) => samples.setInt16(index * 2, decode(value), true));
  }
  return pcm16Wav(new Blob([pcm]), Number(rate));
}
