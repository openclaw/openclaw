import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  boundCodeModeError,
  captureCodeModeOutput,
  captureCodeModeValue,
  CodeModeOutputState,
  isCodeModeTruncationMarker,
  toCodeModeJsonSafe,
} from "./code-mode-json.js";
import { estimateToolResultTextChars } from "./embedded-agent-runner/tool-result-text-budget.js";
import { toolResultFitsBudget } from "./tool-result-limits.js";
import { serializeToolSearchControlResult } from "./tool-search-control-result.js";

function reference(bytes: number, preview: string, id = "result_synthetic") {
  return { id, bytes, count: 1, shape: "object", preview, previewTruncated: true };
}

describe("Code Mode JSON normalization", () => {
  it.each([
    {
      name: "ASCII",
      input: "abcXYZ987!".repeat(6_000),
      hashes: [
        "9f3f1ed210c4ecc2b77ae91e5e11048c789f4849cb6617874d603817de6c4290",
        "4780b2a7a9cc1b0315b4af0b833f7d921a99ea7a2b25b2266fad68c2790bab3d",
      ],
    },
    {
      name: "emoji and supplementary CJK",
      input: "🦞🌍é𠀀".repeat(4_000),
      hashes: [
        "e51cb0b44f12961c0bef69370ce6ad70ca3e1be7592c4c211c078df42c5b43be",
        "2664702e83fdd0f6df05fc5885d20ac0d09f6920a8677c0813ae39c7ef72ef09",
      ],
    },
    {
      name: "lone surrogates",
      input: "\ud800x\udfff🌍".repeat(6_000),
      hashes: [
        "22d8ed39b3bb4a620ca171741c85c00693cd34c3cb8e410c56940d81113597eb",
        "1532b055a4098274ebc02949bde9c323634fe3e32732947c236c20d62d0789e6",
      ],
    },
    {
      name: "deep JSON",
      input: Array.from({ length: 128 }).reduce<unknown>(
        (value) => ({ child: [value] }),
        "deep".repeat(24_000),
      ),
      hashes: [
        "701b6a9030ee83d82dee3933eb439eef2e48db5e9e5aeba82a36ed89a0960d05",
        "af621f8c8410a04ed540f302e129360eaa2877d6664c28e05a398c972fa43997",
      ],
    },
  ])("fits $name with the original bytes and one truncation marker", ({ input, hashes }) => {
    const maxBytes = 65_536;
    for (const network of [true, false]) {
      const state = new CodeModeOutputState(maxBytes, { maxChars: 6_000, maxContextChars: 12_000 });
      const value = typeof input === "string" ? undefined : captureCodeModeValue(input, maxBytes);
      if (!value) {
        state.append(captureCodeModeOutput([input], maxBytes));
      }
      const add = vi.spyOn(WeakSet.prototype, "add");
      const reverse = vi.spyOn(Array.prototype, "toReversed");
      let result;
      let markers: number;
      let reversals: number;
      try {
        result = state.takeResult({ status: "completed" }, { value }, network);
      } finally {
        reversals = reverse.mock.calls.length;
        const candidates = add.mock.calls;
        reverse.mockRestore();
        add.mockRestore();
        markers = candidates.filter(([candidate]) => isCodeModeTruncationMarker(candidate)).length;
      }
      expect(createHash("sha256").update(JSON.stringify(result)).digest("hex")).toBe(
        hashes[Number(network)],
      );
      expect(markers, `network=${network}`).toBe(1);
      expect(reversals, `network=${network}`).toBe(0);
    }
  });

  it.each(["output", "error"])("bounds serialization work for oversized %s", (channel) => {
    const text = "x".repeat(64_000);
    const state = new CodeModeOutputState(65_536, {
      maxChars: 16_000,
      maxContextChars: 32_000,
    });
    if (channel === "output") {
      state.append(captureCodeModeOutput([{ type: "text", text }], 65_536));
    }
    const stringify = JSON.stringify;
    const parse = JSON.parse;
    let serializedChars = 0;
    let parsedChars = 0;
    let serializations = 0;
    const stringSpy = vi.spyOn(globalThis, "String");
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((...args) => {
      serializations++;
      const json = stringify(...args);
      serializedChars += json?.length ?? 0;
      return json;
    });
    const parseSpy = vi.spyOn(JSON, "parse").mockImplementation((...args) => {
      parsedChars += args[0].length;
      return parse(...args);
    });
    let result;
    let stringConversions: number;
    try {
      result = state.takeResult(
        { status: channel === "error" ? "failed" : "completed" },
        channel === "error" ? { error: text } : {},
      );
    } finally {
      stringConversions = stringSpy.mock.calls.length;
      stringSpy.mockRestore();
      spy.mockRestore();
      parseSpy.mockRestore();
    }
    expect(JSON.stringify(result)).toHaveLength(16_000);
    // Trials measure captured JSON and changed prefix intervals, not whole envelopes.
    expect(serializedChars).toBeLessThan(210_000);
    expect(serializations).toBeLessThanOrEqual(5);
    // Rejected complete channels must not be decoded before selecting their bounded prefix.
    expect(parsedChars).toBeLessThan(16_000);
    // Decimal marker widths must not allocate one string per prefix byte.
    expect(stringConversions).toBeLessThan(100);
  });

  it.each([
    [false, false, false, false],
    [false, false, false, true],
    [true, false, false, false],
    [false, true, false, false],
    [false, false, true, false],
    [true, true, true, false],
    [true, true, true, true],
  ])("matches serialized budgets for channel combination %#", (output, value, error, retained) => {
    for (const repeat of [1, 1_024]) {
      const text = 'a"\\\n\r\b\f\t\0é中🌍\ud800z\udfff·꜀ˇ𝍠𠀀\u2028'.repeat(repeat);
      const maxBytes = 8_192;
      const state = new CodeModeOutputState(maxBytes);
      if (output) {
        state.append(captureCodeModeOutput([{ text }, text], maxBytes));
      }
      const params = {
        ...(value ? { value: captureCodeModeValue({ text }, maxBytes) } : {}),
        ...(error ? { error: text } : {}),
        valueGuidance: "Return less data.",
        ...(retained ? { reference: reference(Buffer.byteLength(text), text.slice(0, 128)) } : {}),
      };
      const metadata = {
        status: "completed",
        [text.slice(0, 8)]: { detail: text.slice(0, 128) },
        output: "overwritten",
        value: "metadata value",
        error: "metadata error",
      };
      // Exercise the production projector directly, without a test-only budget API.
      const project = state["createProjector"](params, metadata);
      // Descending and ascending probes cover reuse of measured prefix intervals.
      for (const limit of [maxBytes, 0, 1, maxBytes - 1, 128, 4_096, 512]) {
        const measured = project(limit, "budget");
        const json = serializeToolSearchControlResult({ ...metadata, ...project(limit).channels });
        expect(measured, `repeat=${repeat}, limit=${limit}`).toEqual({
          chars: estimateToolResultTextChars(json),
          contextChars: estimateToolResultTextChars(json, { minimumRawWeight: 2 }),
        });
      }
    }
  });

  it("rejects a model budget that cannot fit the status envelope", () => {
    const state = new CodeModeOutputState(128, { maxChars: 0, maxContextChars: 0 });
    expect(() => state.takeResult({ status: "completed" })).toThrow(
      "Model tool-result budget cannot fit Code Mode status",
    );
  });

  it("projects owned channels over metadata without losing unrelated fields", () => {
    const state = new CodeModeOutputState(1_024);
    state.append(captureCodeModeOutput(["output"], 1_024));
    expect(
      state.takeResult(
        {
          status: "completed",
          telemetry: { calls: 1 },
          output: "stale",
          value: "stale",
          error: "stale",
        },
        { value: captureCodeModeValue("value", 1_024), error: "diagnostic" },
      ),
    ).toEqual({
      status: "completed",
      telemetry: { calls: 1 },
      output: ["output"],
      value: "value",
      error: "diagnostic",
    });
  });

  it.each(["capacity", "undeliverable reference"])(
    "preserves successful output when %s guidance exceeds the model budget",
    (failure) => {
      const value = captureCodeModeValue({ text: "data".repeat(1_000) }, 4_096);
      const budget = { maxChars: 172, maxContextChars: 2_048 };
      const metadata = { status: "completed" };
      const original = new CodeModeOutputState(1_024, budget).takeResult(metadata, { value });
      expect(original).toMatchObject({ status: "completed", value: { truncated: true } });
      const release = vi.fn();
      const output = new CodeModeOutputState(1_024, budget).takeResult(
        metadata,
        { value },
        false,
        () =>
          failure === "capacity"
            ? {
                reason:
                  "Not retained: result-store capacity exceeded. Delete references or return less data.",
              }
            : {
                reference: reference(
                  4_011,
                  "sample",
                  "result_00000000-0000-0000-0000-000000000000",
                ),
                release,
              },
      );
      expect(output).toMatchObject({
        status: "completed",
        value: { truncated: true, guidance: expect.stringContaining("Not retained") },
      });
      expect(output.value).not.toHaveProperty("reference");
      expect(toolResultFitsBudget(JSON.stringify(output), budget)).toBe(true);
      expect(release).toHaveBeenCalledTimes(failure === "capacity" ? 0 : 1);
    },
  );

  it.each([
    { limit: 20, prefix: "" },
    { limit: 24, prefix: 'a"' },
    { limit: 35, prefix: 'a"\\\n\r\t\b\f' },
    { limit: 50, prefix: 'a"\\\n\r\t\b\f\u0000\u0001é' },
    { limit: 72, prefix: 'a"\\\n\r\t\b\f\u0000\u0001é中🌍�za"\\\n\r\t' },
  ])("fits escaped diagnostics at $limit bytes", ({ limit, prefix }) => {
    const error = 'a"\\\n\r\t\b\f\u0000\u0001é中🌍\ud800z'.repeat(8);
    expect(boundCodeModeError(error, limit)).toBe(`${prefix} [error truncated]`);
  });

  it("preserves whole lone surrogates and decodes only partial diagnostics", () => {
    expect(boundCodeModeError("\ud800x", 20)).toBe("\ud800x");
    expect(boundCodeModeError("\ud800".repeat(6), 30)).toBe("��� [error truncated]");
  });

  it.each([
    { limit: 120, prefix: "", omittedBytes: 1000, suffix: "" },
    { limit: 121, prefix: '"', omittedBytes: 999, suffix: "" },
    { limit: 125, prefix: '"a', omittedBytes: 996, suffix: 'a"' },
  ])(
    "fits marker digit-width transitions at $limit bytes",
    ({ limit, prefix, omittedBytes, suffix }) => {
      expect(
        new CodeModeOutputState(limit).take({ value: captureCodeModeValue("a".repeat(998), limit) })
          .value,
      ).toEqual({
        truncated: true,
        omittedBytes,
        guidance: "Output truncated; rerun with narrower args.",
        prefix,
        suffix,
      });
    },
  );

  it("keeps the head and tail of a long value", () => {
    const aggregated = `HEAD\n${"x".repeat(100_000)}\nTAIL exit 1`;
    const value = captureCodeModeValue({ exitCode: 1, aggregated }, 4_096);
    const marker = new CodeModeOutputState(4_096).take({ value }).value;
    expect(marker).toMatchObject({
      prefix: expect.stringMatching(/^\{"exitCode":1,"aggregated":"HEAD/),
      suffix: expect.stringMatching(/TAIL exit 1"\}$/),
    });
  });

  it.each([
    { name: "undefined", value: undefined, expected: null },
    { name: "null", value: null, expected: null },
    { name: "true", value: true, expected: true },
    { name: "false", value: false, expected: false },
    { name: "empty text", value: "", expected: "" },
    { name: "Unicode and escapes", value: '\ud800"\\\n🌍漢字', expected: '\ud800"\\\n🌍漢字' },
    { name: "negative zero", value: -0, expected: 0 },
    { name: "NaN", value: Number.NaN, expected: null },
    { name: "infinity", value: Infinity, expected: null },
    { name: "bigint", value: 12n, expected: "12" },
    { name: "symbol", value: Symbol("synthetic"), expected: null },
    { name: "ordinary Error", value: new Error("synthetic"), expected: {} },
  ])("preserves $name through normalization and capture", ({ value, expected }) => {
    expect(toCodeModeJsonSafe(value)).toEqual(expected);
    expect(captureCodeModeValue(value, 1_024)).toEqual({
      kind: "complete",
      json: JSON.stringify(expected),
    });
  });

  it("keeps captured and delivered structured values detached from later mutation", async () => {
    const input = { nested: { label: "before" }, items: ["before"] };
    const normalized = toCodeModeJsonSafe(input);
    const captured = captureCodeModeValue(input, 1_024);
    input.nested.label = "after";
    input.items.push("after");
    expect(normalized).toEqual({ nested: { label: "before" }, items: ["before"] });
    expect(captured).toEqual({
      kind: "complete",
      json: '{"nested":{"label":"before"},"items":["before"]}',
    });

    const state = new CodeModeOutputState(65_536, { maxChars: 2_048, maxContextChars: 4_096 });
    state.append(captureCodeModeOutput([{ type: "text", text: "x".repeat(10_000) }], 65_536));
    const first = state.takeResult({ status: "completed" }, { value: captured });
    expect(first.value).toEqual(normalized);
    expect(first.output).toEqual([expect.objectContaining({ truncated: true })]);
    if (!first.value || typeof first.value !== "object") {
      throw new Error("Expected a structured delivered value");
    }
    Object.assign(first.value, { nested: { label: "changed after delivery" } });
    await Promise.resolve();

    const second = state.takeResult({ status: "completed" }, { value: captured });
    expect(second).toMatchObject({ value: normalized, output: [] });
  });

  it("retains cycle fallbacks and normalizes each output entry with the root toJSON key", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const error = Object.assign(new Error("synthetic"), { cyclic });
    expect(toCodeModeJsonSafe(cyclic)).toBe("[object Object]");
    expect(toCodeModeJsonSafe(error)).toEqual({ name: "Error", message: "synthetic" });
    const keys: string[] = [];
    const output: unknown[] = [];
    output[2] = {
      toJSON(key: string) {
        keys.push(key);
        return { value: "kept" };
      },
    };
    expect(captureCodeModeOutput(output, 1_024)).toEqual({
      count: 3,
      source: { kind: "complete", json: '[null,null,{"value":"kept"}]' },
    });
    expect(keys).toEqual([""]);
    expect(Object.hasOwn(output, 0)).toBe(false);
  });
});
