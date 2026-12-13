import { expect, it } from "vitest";
import { encodeMulaw8kWav } from "./mulaw-wav.js";

it("encodes canonical mono PCM16 WAV bytes across captured chunk boundaries", () => {
  const wav = Buffer.from(encodeMulaw8kWav([new Uint8Array([255, 0]), new Uint8Array([128, 127])]));
  expect(wav.subarray(0, 44).toString("hex")).toBe(
    "524946462c00000057415645666d74201000000001000100401f0000803e0000020010006461746108000000",
  );
  expect([...Array(4)].map((_, index) => wav.readInt16LE(44 + index * 2))).toEqual([
    0, -32124, 32124, 0,
  ]);
  expect(Buffer.from(encodeMulaw8kWav([new Uint8Array([255, 0, 128, 127])]))).toEqual(wav);
});
