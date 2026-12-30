import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { resolvePromptHistoryLimit } from "./number-runtime.js";

const loadTimeoutSettings = vi.hoisted(() => vi.fn());
vi.mock(
  import("../../packages/normalization-core/src/timeout-defaults.ts"),
  async (importOriginal) => {
    loadTimeoutSettings();
    return await importOriginal();
  },
);

it("keeps runtime timeout settings out of ordinary numeric imports", async () => {
  const numeric = await import("./number-runtime.js");
  expect(numeric.clamp(9, 0, 4)).toBe(4);
  expect.soft(loadTimeoutSettings).not.toHaveBeenCalled();
  expect.soft(numeric).not.toHaveProperty("resolveTimeoutMs");
  expect.soft(numeric).not.toHaveProperty("resolveTimeoutSeconds");
});

it("keeps numeric helper bundles browser-safe", async () => {
  const result = await build({
    stdin: {
      contents: 'export { clamp } from "./number-runtime.ts";',
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    },
    bundle: true,
    format: "cjs",
    platform: "browser",
    write: false,
  });
  const output = result.outputFiles[0];
  assert(output);
  const module: { exports: { clamp?: (value: number, min: number, max: number) => number } } = {
    exports: {},
  };
  runInNewContext(output.text, { module });
  assert(module.exports.clamp);
  expect(module.exports.clamp(-1, 0, 10)).toBe(0);
  expect(module.exports.clamp(1.5, 0, 10)).toBe(1.5);
  expect(module.exports.clamp(11, 0, 10)).toBe(10);
});

describe("private observed-message history policy", () => {
  it("applies channel defaults, explicit disablement, and the message ceiling", () => {
    expect(resolvePromptHistoryLimit(undefined)).toBe(50);
    expect(resolvePromptHistoryLimit(12)).toBe(12);
    expect(resolvePromptHistoryLimit(Number.MAX_SAFE_INTEGER)).toBe(50);
    expect(resolvePromptHistoryLimit(Number.MAX_SAFE_INTEGER, 10)).toBe(10);
    expect(resolvePromptHistoryLimit(0, 10)).toBe(0);
    expect(resolvePromptHistoryLimit(5000, 10)).toBe(200);
  });

  it("bounds fallback windows for the schema maximum", () => {
    const configured = Number.MAX_SAFE_INTEGER;
    expect(resolvePromptHistoryLimit(configured, 5000)).toBe(200);
    expect(resolvePromptHistoryLimit(configured, -1)).toBe(0);
    expect(resolvePromptHistoryLimit(configured, Number.POSITIVE_INFINITY)).toBe(0);
  });
});
