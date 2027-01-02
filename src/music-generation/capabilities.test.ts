import { describe, expect, it } from "vitest";
import {
  listSupportedMusicGenerationModes,
  resolveMusicGenerationModeCapabilities,
  validateMusicGenerationDuration,
} from "./capabilities.js";

describe("music-generation capabilities", () => {
  it("requires explicit edit capabilities before advertising edit mode", () => {
    expect(listSupportedMusicGenerationModes({ capabilities: { maxInputImages: 2 } })).toEqual([
      "generate",
    ]);
  });

  it("does not infer edit capabilities from aggregate fields", () => {
    expect(
      resolveMusicGenerationModeCapabilities({
        provider: { capabilities: { maxInputImages: 1 } },
        inputImageCount: 1,
      }),
    ).toBeUndefined();
  });

  it.each(["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"])(
    "ignores inherited duration constraints for %s",
    (model) => {
      expect(
        validateMusicGenerationDuration({
          capabilities: {
            durationConstraintsByModel: { own: { minSeconds: 5, maxSeconds: 10 } },
          },
          model,
          durationSeconds: 7,
        }),
      ).toBe(false);
    },
  );

  it("enforces an own duration constraint", () => {
    const capabilities = {
      durationConstraintsByModel: {
        own: { minSeconds: 5, maxSeconds: 10, integer: true },
        off: false as const,
      },
    };
    expect(
      validateMusicGenerationDuration({ capabilities, model: "own", durationSeconds: 7 }),
    ).toBe(true);
    expect(() =>
      validateMusicGenerationDuration({ capabilities, model: "own", durationSeconds: 11 }),
    ).toThrow("own requires durationSeconds between 5 and 10 (integer seconds).");
    expect(() =>
      validateMusicGenerationDuration({ capabilities, model: "off", durationSeconds: 7 }),
    ).toThrow("off does not support durationSeconds.");
  });
});
