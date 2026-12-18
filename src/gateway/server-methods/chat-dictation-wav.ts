import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";

export function isDictationWav(wavBase64: string): boolean {
  if (wavBase64.length > MAX_PAYLOAD_BYTES) {
    return false;
  }
  const wav = Buffer.from(wavBase64, "base64");
  if (wav.length <= 44 || wav.length % 2 || wav.toString("base64") !== wavBase64) {
    return false;
  }
  const rate = wav.readUInt32LE(24);
  return (
    rate >= 8000 &&
    rate <= 48000 &&
    wav.toString("latin1", 0, 4) === "RIFF" &&
    wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString("latin1", 8, 16) === "WAVEfmt " &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === 1 &&
    wav.readUInt32LE(28) === rate * 2 &&
    wav.readUInt16LE(32) === 2 &&
    wav.readUInt16LE(34) === 16 &&
    wav.toString("latin1", 36, 40) === "data" &&
    wav.readUInt32LE(40) === wav.length - 44
  );
}
