import { expect, it } from "vitest";
import {
  normalizeDurationToClosestMax,
  resolveClosestAspectRatio,
  resolveClosestResolution,
  resolveClosestSize,
  resolveMediaGeometryOverrides,
} from "./normalization.js";

type GeometryCase = {
  name: string;
  normalize: (values: string[]) => string | undefined;
  values: string[];
  expected: string | undefined;
};
it.each`
  name                  | normalize                                                                                                                 | values                                     | expected
  ${"unsafe size"}      | ${(supportedSizes: string[]) => resolveClosestSize({ requestedSize: "9007199254740993x3", supportedSizes })}              | ${["1024x1024", "1536x1024"]}              | ${undefined}
  ${"closest size"}     | ${(supportedSizes: string[]) => resolveClosestSize({ requestedSize: "1792x1024", supportedSizes })}                       | ${["1024x1024", "1024x1536", "1536x1024"]} | ${"1536x1024"}
  ${"resolution units"} | ${(supportedResolutions: string[]) => resolveClosestResolution({ requestedResolution: "4K", supportedResolutions })}      | ${["768P", "1080P"]}                       | ${undefined}
  ${"ratio tie"}        | ${(supportedAspectRatios: string[]) => resolveClosestAspectRatio({ requestedAspectRatio: "3:3", supportedAspectRatios })} | ${["invalid", "2:2", "1:1"]}               | ${"1:1"}
  ${"size tie"}         | ${(supportedSizes: string[]) => resolveClosestSize({ requestedAspectRatio: "1:1", supportedSizes })}                      | ${["invalid", "128x128", "64x64"]}         | ${"64x64"}
  ${"resolution tie"}   | ${(supportedResolutions: string[]) => resolveClosestResolution({ requestedResolution: "480P", supportedResolutions })}    | ${["invalid", "360P", "600P"]}             | ${"600P"}
`(
  "normalizes $name independent of provider order",
  ({ normalize, values, expected }: GeometryCase) => {
    for (const ordered of [values, values.toReversed()]) {
      expect(normalize(ordered)).toBe(expected);
    }
  },
);

it("clamps durations to the closest supported max", () => {
  expect(normalizeDurationToClosestMax(12, 8)).toBe(8);
  expect(normalizeDurationToClosestMax(6, 8)).toBe(6);
});

it.each([
  { ratio: "9:16", applied: "9:16", normalization: {}, ignored: "size" },
  {
    ratio: "10:17",
    applied: "9:16",
    normalization: { aspectRatio: { requested: "10:17", applied: "9:16" } },
    ignored: "size",
  },
  { ratio: "adaptive", applied: "adaptive", normalization: {}, ignored: "size" },
  {
    ratio: "invalid",
    applied: "16:9",
    normalization: { aspectRatio: { applied: "16:9", derivedFrom: "size" } },
    ignored: "aspectRatio",
  },
  {
    ratio: undefined,
    applied: "16:9",
    normalization: { aspectRatio: { applied: "16:9", derivedFrom: "size" } },
    ignored: undefined,
  },
])("attributes $ratio on a ratio-only route", ({ ratio, applied, normalization, ignored }) => {
  const size = "1280x720";
  const result = resolveMediaGeometryOverrides({
    size,
    aspectRatio: ratio,
    capabilities: { supportsAspectRatio: true, aspectRatios: ["16:9", "9:16", "adaptive"] },
    reportUnrecognizedOverrides: true,
  });
  expect(result.size).toBeUndefined();
  expect(result.aspectRatio).toBe(applied);
  expect(result.normalization).toEqual(normalization);
  expect(result.ignoredOverrides).toEqual(
    ignored ? [{ key: ignored, value: ignored === "size" ? size : ratio }] : [],
  );
});
