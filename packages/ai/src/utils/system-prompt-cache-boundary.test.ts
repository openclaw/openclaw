// System prompt cache-boundary tests cover the internal marker that separates
// stable prompt text from dynamic per-turn additions.
import { describe, expect, it, vi } from "vitest";
import {
  createSystemPromptCacheBoundaryStripper,
  ensureSystemPromptCacheBoundary,
  prependSystemPromptAdditionAfterCacheBoundary,
  prepareSystemPrompt,
  splitSystemPromptCacheBoundary,
  splitSystemPromptCacheBoundaryForWire,
  stripSystemPromptCacheBoundary,
  SYSTEM_PROMPT_CACHE_BOUNDARY,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END,
} from "./system-prompt-cache-boundary.js";

describe("system prompt cache boundary helpers", () => {
  it("normalizes malformed surrogates and whitespace in dynamic prompt sections", () => {
    const high = String.fromCharCode(0xd83d);

    expect(
      prependSystemPromptAdditionAfterCacheBoundary({
        systemPrompt: `Stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic${high} suffix  \r\n\r\nMore detail \t\r\n`,
        systemPromptAddition: `  Per-turn${high} context \r\nSecond line\t\r\n`,
      }),
    ).toBe(
      `Stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}Per-turn context\nSecond line\n\nDynamic suffix\n\nMore detail`,
    );
  });
});

describe("ensureSystemPromptCacheBoundary", () => {
  it("returns a marker-bearing prompt unchanged", () => {
    const prompt = `Stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic suffix`;
    expect(ensureSystemPromptCacheBoundary(prompt)).toBe(prompt);
  });

  it("uses a per-turn addition directly when the base prompt is empty", () => {
    expect(
      prependSystemPromptAdditionAfterCacheBoundary({
        systemPrompt: ensureSystemPromptCacheBoundary(""),
        systemPromptAddition: "Per-turn media task hint",
      }),
    ).toBe("Per-turn media task hint");
  });

  it("lets a per-turn addition split into the uncached suffix for a marker-free prompt", () => {
    // Marker-free overrides become stable prefixes; additions stay in the
    // dynamic suffix so prompt-cache bytes remain deterministic.
    const result = prependSystemPromptAdditionAfterCacheBoundary({
      systemPrompt: ensureSystemPromptCacheBoundary("Marker-free override"),
      systemPromptAddition: "Per-turn media task hint",
    });
    expect(splitSystemPromptCacheBoundary(result)).toEqual({
      stablePrefix: "Marker-free override",
      dynamicSuffix: "Per-turn media task hint",
    });
    expect(splitSystemPromptCacheBoundaryForWire(result)).toEqual({
      stablePrefix: "Marker-free override",
      dynamicSuffix: "\nPer-turn media task hint",
    });
    expect(
      splitSystemPromptCacheBoundaryForWire(
        ensureSystemPromptCacheBoundary("Marker-free override"),
      ),
    ).toEqual({ stablePrefix: "Marker-free override\n", dynamicSuffix: "" });
    expect(splitSystemPromptCacheBoundaryForWire(SYSTEM_PROMPT_CACHE_BOUNDARY)).toEqual({
      stablePrefix: "",
      dynamicSuffix: "\n",
    });
  });
});

it("rerenders old large prompts after the stripped prompt byte budget fills", () => {
  const prompt = (label: string) =>
    `${label}${"x".repeat(850_000)}${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic guidance`;
  const oldest = prompt("oldest");
  const middle = prompt("middle");
  const newest = prompt("newest");
  const oldestWire = stripSystemPromptCacheBoundary(oldest);
  stripSystemPromptCacheBoundary(middle);
  const newestWire = stripSystemPromptCacheBoundary(newest);

  const replaceAll = vi.spyOn(String.prototype, "replaceAll");
  try {
    const cached = stripSystemPromptCacheBoundary(newest);
    const hotReplacements = replaceAll.mock.calls.length;
    const reread = stripSystemPromptCacheBoundary(oldest);
    const oldReplacements = replaceAll.mock.calls.length - hotReplacements;

    expect(cached).toBe(newestWire);
    expect(hotReplacements).toBe(0);
    expect(reread).toBe(oldestWire);
    expect(oldReplacements).toBeGreaterThan(0);
  } finally {
    replaceAll.mockRestore();
  }
});

describe("relocatable region splitting", () => {
  const marked = (facts: string) =>
    `${SYSTEM_PROMPT_RELOCATABLE_BOUNDARY}${facts}${SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END}`;

  it("strips both markers from prompt text", () => {
    const stripped = stripSystemPromptCacheBoundary(
      `Behavioral guidance${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic suffix${marked("Runtime: session=alpha")}`,
    );
    expect(stripped).not.toContain("OPENCLAW-RELOCATABLE-BOUNDARY");
    expect(stripped).toContain("Runtime: session=alpha");
    expect(stripped).toBe("Behavioral guidance\nDynamic suffix\nRuntime: session=alpha");
  });

  it("removes a cache marker exposed by a wrapper's earlier relocation-marker removal", () => {
    const stripForProvider = createSystemPromptCacheBoundaryStripper();
    const systemPrompt = `Stable\n<!-- OPENCLAW_CACHE_${SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END}BOUNDARY -->\nDynamic`;
    const context = stripForProvider({
      systemPrompt,
      preparedSystemPrompt: prepareSystemPrompt(systemPrompt),
    });
    expect(context.systemPrompt).toBe(`Stable${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic`);
    expect(context.preparedSystemPrompt.instructions).toBe("Stable\nDynamic");
  });
});
