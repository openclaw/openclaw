export const DICTATION_SAMPLE_RATE_HZ = 8000;
export const MAX_DICTATION_PCM_BYTES = 30 * DICTATION_SAMPLE_RATE_HZ * 2;
export const WAV_HEADER_BYTES = 44;

export function pcm16WavHeader(length: number, sampleRate: number) {
  const header = new Uint8Array(WAV_HEADER_BYTES);
  const view = new DataView(header.buffer);
  const ascii = new TextEncoder();
  header.set(ascii.encode("RIFF"), 0);
  view.setUint32(4, 36 + length, true);
  header.set(ascii.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  header.set(ascii.encode("data"), 36);
  view.setUint32(40, length, true);
  return header;
}
