import { describe, expect, it } from "vitest";
import { normalizeVideoGenerationDuration } from "./duration-support.js";
import type { VideoGenerationProvider } from "./provider-types.js";

describe("normalizeVideoGenerationDuration", () => {
  const supportedDurationSecondsByModel = { m1: [5, 10] };
  const provider: VideoGenerationProvider = {
    id: "synthetic-video",
    label: "Synthetic video",
    capabilities: {
      generate: { supportedDurationSeconds: [10, 20], supportedDurationSecondsByModel },
    },
    generateVideo: async () => ({ videos: [] }),
  };

  it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "unknown-model"])(
    "uses provider durations for %s",
    (model) => {
      expect(normalizeVideoGenerationDuration({ provider, model, durationSeconds: 16 })).toBe(20);
    },
  );

  it("uses an own model override", () => {
    const params = { provider, model: "m1", durationSeconds: 16 };
    expect(normalizeVideoGenerationDuration(params)).toBe(10);
  });

  it.each([
    { supportedDurationSeconds: [4, 8], durationSeconds: 6, expected: 8 },
    { supportedDurationSeconds: [], durationSeconds: 6.3, expected: 6 },
  ])("uses explicit $supportedDurationSeconds instead of provider capabilities", (params) => {
    expect(
      normalizeVideoGenerationDuration({
        provider,
        durationSeconds: params.durationSeconds,
        supportedDurationSeconds: params.supportedDurationSeconds,
      }),
    ).toBe(params.expected);
  });
});
