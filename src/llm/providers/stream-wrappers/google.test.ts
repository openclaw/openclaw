import { describe, expect, it } from "vitest";
import { sanitizeGoogleThinkingPayload } from "./google-thinking-payload.js";

type ThinkingCase = [
  modelId: string,
  thinkingLevel: Parameters<typeof sanitizeGoogleThinkingPayload>[0]["thinkingLevel"],
  initial: Record<string, unknown>,
  expected?: Record<string, unknown>,
  container?: "config" | "generationConfig",
];

const thoughts = { includeThoughts: true };
const budget = { thinkingBudget: 0 };
const heliumThinkingMap = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
} as const;

describe("sanitizeGoogleThinkingPayload", () => {
  it.each<ThinkingCase>([
    [
      "google/gemini-4-argon",
      undefined,
      { thinkingBudget: 8192, ...thoughts },
      { thinkingLevel: "MEDIUM", ...thoughts },
    ],
    ["gemini-4-argon", "off", budget, { thinkingLevel: "LOW" }],
    [
      "gemini-4-argon",
      "adaptive",
      { thinkingBudget: 8192, thinkingLevel: "HIGH", ...thoughts },
      { ...thoughts, thinkingLevel: "MEDIUM" },
    ],
    ["gemini-2.5-pro", undefined, budget],
    ["google/gemini-2.5-pro-preview", undefined, budget],
    ["gemini-2.5-pro", undefined, { ...budget, ...thoughts }, thoughts],
    ["gemini-2.5-pro", undefined, { ...budget, ...thoughts }, thoughts, "generationConfig"],
    ["gemini-2.5-flash", undefined, budget, budget],
    ["gemini-2.5-pro", undefined, { thinkingBudget: 1000 }, { thinkingBudget: 1000 }],
    [
      "gemini-3.1-pro-preview",
      "high",
      { thinkingBudget: 2048, ...thoughts },
      { ...thoughts, thinkingLevel: "HIGH" },
    ],
    [
      "gemini-3.1-pro-preview",
      "medium",
      { ...thoughts, thinkingLevel: "MEDIUM" },
      { ...thoughts, thinkingLevel: "MEDIUM" },
    ],
    ["gemini-flash-latest", "off", budget, { thinkingLevel: "MINIMAL" }, "generationConfig"],
    ["gemini-helium", "off", budget, { thinkingLevel: "MINIMAL" }],
    [
      "google-vertex/gemini-helium",
      undefined,
      { thinkingBudget: 8192, ...thoughts },
      { thinkingLevel: "MEDIUM", ...thoughts },
    ],
    [
      "gemini-helium",
      "adaptive",
      { thinkingBudget: 8192, thinkingLevel: "HIGH", ...thoughts },
      { ...thoughts, thinkingLevel: "MEDIUM" },
    ],
    [
      "gemini-3-flash-preview",
      "medium",
      { thinkingBudget: -1, ...thoughts },
      { ...thoughts, thinkingLevel: "MEDIUM" },
    ],
    [
      "gemini-3-flash-preview",
      "adaptive",
      { thinkingBudget: 8192, ...thoughts },
      { ...thoughts, thinkingLevel: "MEDIUM" },
    ],
    [
      "gemini-2.5-flash",
      "adaptive",
      { thinkingBudget: 8192, ...thoughts },
      { ...thoughts, thinkingBudget: -1 },
    ],
    [
      "gemini-2.5-pro",
      "adaptive",
      { thinkingBudget: 8192, ...thoughts },
      { ...thoughts, thinkingBudget: -1 },
    ],
    [
      "gemini-2.5-flash-lite",
      "adaptive",
      { thinkingBudget: 8192, ...thoughts },
      { ...thoughts, thinkingBudget: -1 },
    ],
  ])(
    "normalizes %s / %s / %j",
    (modelId, thinkingLevel, initial, expected, container = "config") => {
      const config: { thinkingConfig?: Record<string, unknown> } = {
        thinkingConfig: { ...initial },
      };
      sanitizeGoogleThinkingPayload({ payload: { [container]: config }, modelId, thinkingLevel });
      if (expected === undefined) {
        expect(config).not.toHaveProperty("thinkingConfig");
      } else {
        expect(config.thinkingConfig).toEqual(expected);
      }
    },
  );

  it.each([
    [
      "gemini-helium",
      undefined,
      { thinkingBudget: 8192, ...thoughts },
      { thinkingLevel: "MEDIUM", ...thoughts },
    ],
    ["gemini-helium", "off" as const, budget, { thinkingLevel: "MINIMAL" }],
    ["gemini-4-helium", "minimal" as const, budget, { thinkingLevel: "MINIMAL" }],
    [
      "gemini-helium",
      "xhigh" as const,
      { thinkingBudget: 8192, ...thoughts },
      { thinkingLevel: "XHIGH", ...thoughts },
    ],
    [
      "gemini-helium",
      "adaptive" as const,
      { thinkingBudget: 8192, thinkingLevel: "HIGH", ...thoughts },
      { ...thoughts, thinkingLevel: "MEDIUM" },
    ],
  ])("normalizes mapped %s / %s / %j", (modelId, thinkingLevel, initial, expected) => {
    const config: { thinkingConfig?: Record<string, unknown> } = {
      thinkingConfig: { ...initial },
    };
    sanitizeGoogleThinkingPayload({
      payload: { generationConfig: config },
      modelId,
      thinkingLevel,
      thinkingLevelMap: heliumThinkingMap,
    });
    expect(config.thinkingConfig).toEqual(expected);
  });

  it.each([
    {
      thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
      thinkingLevel: "xhigh",
      expected: "XHIGH",
    },
    {
      thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
      thinkingLevel: "max",
      expected: "XHIGH",
    },
    {
      thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
      thinkingLevel: "high",
      expected: "HIGH",
    },
    { thinkingLevelMap: { minimal: null }, thinkingLevel: "xhigh", expected: "HIGH" },
    { thinkingLevelMap: { minimal: null, xhigh: null }, thinkingLevel: "xhigh", expected: "HIGH" },
  ] as const)(
    "keeps Gemini thinkingLevelMap $thinkingLevelMap at $thinkingLevel as $expected",
    ({ thinkingLevelMap, thinkingLevel, expected }) => {
      const config: { thinkingConfig?: Record<string, unknown> } = {
        thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
      };
      sanitizeGoogleThinkingPayload({
        payload: { config },
        modelId: "gemini-4-hydrogen",
        thinkingLevel,
        thinkingLevelMap,
      });
      expect(config.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: expected });
    },
  );

  it("preserves an upstream XHIGH thinkingLevel without a row map", () => {
    const config: { thinkingConfig?: Record<string, unknown> } = {
      thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" },
    };
    sanitizeGoogleThinkingPayload({ payload: { config }, modelId: "gemini-4-hydrogen" });
    expect(config.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "XHIGH" });
  });
});
