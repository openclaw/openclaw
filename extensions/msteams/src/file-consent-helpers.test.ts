import { describe, expect, it } from "vitest";
import { requiresFileConsent } from "./file-consent-helpers.js";

describe("requiresFileConsent", () => {
  const thresholdBytes = 4 * 1024 * 1024;

  it.each([
    ["personal", undefined, 1000, true],
    ["personal", "image/jpeg", thresholdBytes - 1, false],
  ] as const)(
    "%s chat with %s at %i bytes requires consent: %s",
    (conversationType, contentType, bufferSize, expected) => {
      expect(requiresFileConsent({ conversationType, contentType, bufferSize })).toBe(expected);
    },
  );
});
