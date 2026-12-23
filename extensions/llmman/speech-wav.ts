export const SPEECH_SAMPLE_RATE_HZ = 16_000;

export function isSpeechReadyWav(buffer: Buffer): boolean {
  if (
    buffer.length < 44 ||
    buffer.toString("latin1", 0, 4) !== "RIFF" ||
    buffer.toString("latin1", 8, 12) !== "WAVE"
  ) {
    return false;
  }
  let offset = 12;
  let formatOk = false;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("latin1", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt " && size >= 16 && offset + 24 <= buffer.length) {
      formatOk =
        buffer.readUInt16LE(offset + 8) === 1 &&
        buffer.readUInt16LE(offset + 10) === 1 &&
        buffer.readUInt32LE(offset + 12) === SPEECH_SAMPLE_RATE_HZ &&
        buffer.readUInt16LE(offset + 22) === 16;
    } else if (id === "data") {
      return formatOk;
    }
    offset += 8 + size + (size % 2);
  }
  return false;
}
