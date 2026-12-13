import { mulawToLinear } from "./g711.js";

export function encodeMulaw8kWav(chunks: readonly Uint8Array[]): ArrayBuffer {
  const pcmBytes = chunks.reduce((bytes, chunk) => bytes + chunk.length * 2, 0);
  const wav = new ArrayBuffer(44 + pcmBytes);
  const view = new DataView(wav);
  view.setUint32(0, 0x52494646);
  view.setUint32(4, 36 + pcmBytes, true);
  view.setUint32(8, 0x57415645);
  view.setUint32(12, 0x666d7420);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8_000, true);
  view.setUint32(28, 16_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461);
  view.setUint32(40, pcmBytes, true);
  let offset = 44;
  for (const chunk of chunks) {
    for (const sample of chunk) {
      view.setInt16(offset, mulawToLinear(sample), true);
      offset += 2;
    }
  }
  return wav;
}
