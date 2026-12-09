import { describe, expect, it } from "vitest";
import { createStreamingPcmResampler, mulawToPcmInto, resamplePcm } from "./audio-codec.js";

describe("mulawToPcmInto", () => {
  it.each([2, 3])("writes PCM into a destination at byte offset %i", (offset) => {
    const mulaw = Buffer.from([0x00, 0x80, 0x7f, 0xff, 0x10, 0x90]);
    const storage = Buffer.alloc(offset + mulaw.length * 2 + 1, 0x55);
    const destination = storage.subarray(offset, -1);

    mulawToPcmInto(mulaw, destination);

    expect(destination).toEqual(Buffer.from("84827c7d0000000084c17c3e", "hex"));
    expect(storage.subarray(0, offset)).toEqual(Buffer.alloc(offset, 0x55));
    expect(storage.at(-1)).toBe(0x55);
  });

  it.each([3, 5])("rejects a %i-byte destination before writing a sample", (length) => {
    const destination = Buffer.alloc(length, 0x55);

    expect(() => mulawToPcmInto(Buffer.from([0x00, 0x80]), destination)).toThrow(RangeError);
    expect(destination).toEqual(Buffer.alloc(length, 0x55));
  });
});

function createSine(sampleRate: number, durationMs: number): Buffer {
  const sampleCount = Math.floor((sampleRate * durationMs) / 1_000);
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) {
    pcm.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 20_000),
      index * 2,
    );
  }
  return pcm;
}

function processInFrames(input: Buffer, inputRate: number, outputRate: number) {
  const resampler = createStreamingPcmResampler(inputRate, outputRate);
  const frameBytes = (inputRate / 50) * 2;
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < input.length; offset += frameBytes) {
    chunks.push(resampler.process(input.subarray(offset, offset + frameBytes)));
  }
  chunks.push(resampler.flush());
  return chunks;
}

it.each([
  [239, 439],
  [240, 441],
  [241, 442],
])("resamples %i samples at 24 kHz to %i at 44.1 kHz", (inputSamples, outputSamples) => {
  const input = Buffer.alloc(inputSamples * 2, 0x2a);
  const expected = Buffer.alloc(outputSamples * 2, 0x2a);
  expect(resamplePcm(input, 24_000, 44_100)).toEqual(expected);
  expect(Buffer.concat(processInFrames(input, 24_000, 44_100))).toEqual(expected);
});

it("preserves the sample count around exact PCM durations across chunk boundaries", () => {
  const seed = 0x205237;
  let state = seed;
  const nextChunkSamples = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return 160 + Math.floor((state / 2 ** 32) * 320);
  };

  for (const [inputRate, outputRate] of [
    [48_000, 44_100],
    [44_100, 48_000],
  ] as const) {
    for (const durationMs of [10, 20, 40]) {
      for (const delta of [-1, 0, 1]) {
        const inputSamples = (durationMs * inputRate) / 1_000 + delta;
        const input = Buffer.alloc(inputSamples * 2);
        const stream = createStreamingPcmResampler(inputRate, outputRate);
        let streamedBytes = 0;
        for (let start = 0; start < input.length;) {
          const end = start + nextChunkSamples() * 2;
          streamedBytes += stream.process(input.subarray(start, end)).length;
          start = end;
        }
        streamedBytes += stream.flush().length;

        // Use exact integer arithmetic as the oracle for the declared PCM duration.
        const expectedSamples = Number(
          (BigInt(inputSamples) * BigInt(outputRate)) / BigInt(inputRate),
        );
        expect
          .soft(
            [resamplePcm(input, inputRate, outputRate).length / 2, streamedBytes / 2],
            `whole and streamed: seed 0x${seed.toString(16)}, ${inputSamples} samples at ${inputRate} → ${outputRate} Hz`,
          )
          .toEqual([expectedSamples, expectedSamples]);
      }
    }
  }
});

describe("createStreamingPcmResampler", () => {
  it.each([
    [48_000, 24_000, [473, 480, 7]],
    [24_000, 48_000, [930, 960, 30]],
    [24_000, 44_100, [855, 882, 27]],
  ])("preserves the filter lookahead for 20 ms frames at %i to %i Hz", (input, output, samples) => {
    const frames = processInFrames(createSine(input, 40), input, output);
    expect(frames.map((frame) => frame.length / 2)).toEqual(samples);
  });

  it("matches whole-buffer resampling across 20 ms chunk boundaries", () => {
    const input = createSine(48_000, 1_000);
    const streamed = Buffer.concat(processInFrames(input, 48_000, 24_000));
    const oneShot = resamplePcm(input, 48_000, 24_000);

    expect(Math.abs(streamed.length - oneShot.length)).toBeLessThanOrEqual(2);
    for (let offset = 32; offset < Math.min(streamed.length, oneShot.length) - 32; offset += 2) {
      expect(
        Math.abs(streamed.readInt16LE(offset) - oneShot.readInt16LE(offset)),
      ).toBeLessThanOrEqual(3);
    }
  });

  it("keeps chunk-seam jumps within the continuous signal envelope", () => {
    const input = createSine(8_000, 1_000);
    const chunks = processInFrames(input, 8_000, 24_000);
    const streamed = Buffer.concat(chunks);
    const seamSamples = new Set<number>();
    let samples = 0;
    for (const chunk of chunks.slice(0, -1)) {
      samples += chunk.length / 2;
      seamSamples.add(samples);
    }

    let maxSeamJump = 0;
    let maxInteriorJump = 0;
    for (let sample = 1; sample < streamed.length / 2; sample += 1) {
      const jump = Math.abs(
        streamed.readInt16LE(sample * 2) - streamed.readInt16LE((sample - 1) * 2),
      );
      if (seamSamples.has(sample)) {
        maxSeamJump = Math.max(maxSeamJump, jump);
      } else {
        maxInteriorJump = Math.max(maxInteriorJump, jump);
      }
    }

    expect(maxSeamJump).toBeLessThanOrEqual(maxInteriorJump + 3);
  });
});
