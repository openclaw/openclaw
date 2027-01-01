import { describe, expect, it, vi } from "vitest";
import {
  createReasoningProgressAccumulator,
  formatReasoningProgressDisplayLine,
} from "./progress-draft-status-text.js";

describe("reasoning progress", () => {
  it.each([
    ["", "", false],
    ["", "", true],
    ["<think>", "", false],
    ["<think>", "</think>", true],
    ["_", "", false],
    ["Thinking\n\n_", "_", true],
  ] as const)("avoids repeated tag scans for %s…%s (snapshot=%s)", (open, close, snapshot) => {
    const progress = createReasoningProgressAccumulator();
    const start = "Checking the first source";
    let full = start;
    progress.merge(open + start + close, { snapshot });
    const scans = vi.spyOn(String.prototype, "matchAll");
    let merged = "";
    try {
      for (let i = 0; i < 100; i++) {
        full += " again";
        merged = progress.merge(snapshot ? open + full + close : " again", { snapshot });
      }
      progress.format(merged, 18);
      expect(scans).not.toHaveBeenCalled();
    } finally {
      scans.mockRestore();
    }
    expect(merged).toBe(open.includes("_") ? `_${full}${close}` : full);
    expect(progress.format(merged, 18)).toBe(open === "_" ? "__Checking the…_" : "_Checking the…_");
  });

  it.each([
    [
      "<think>Checking the first source</think>",
      "<think>Checking the first source `</think>` again</think>",
    ],
    ["<think>Checking the first source</think>", "<think>Checking the first source</think>hidden"],
    ["_Checking the first source_", "_Checking the first source_ again"],
    ["Checking the first source", "Checking the first source `<think>` again"],
  ])("preserves parser semantics when %s becomes %s", (start, replacement) => {
    const progress = createReasoningProgressAccumulator();
    progress.merge(start, { snapshot: true });
    const merged = progress.merge(replacement, { snapshot: true });
    const fresh = createReasoningProgressAccumulator().merge(replacement);
    expect(merged).toBe(fresh);
    for (const limit of [1, 18, 100]) {
      expect(progress.format(merged, limit)).toBe(formatReasoningProgressDisplayLine(fresh, limit));
    }
  });

  it("isolates simultaneous previews and formats the visible suffix after work", () => {
    const first = createReasoningProgressAccumulator();
    const second = createReasoningProgressAccumulator();
    first.merge("Checking the first source");
    second.merge("Checking the second source");
    expect(first.merge(" again")).toBe("Checking the first source again");
    expect(second.merge(" now")).toBe("Checking the second source now");
    expect(first.format("_new work_", 80)).toBe("_new work_");
    expect(first.merge("Thinking\n\n_replaced_")).toBe("_replaced_");
  });

  it("keeps whitespace at chunk boundaries and handles a replaced snapshot and reset", () => {
    const progress = createReasoningProgressAccumulator();
    progress.merge("Checking the first source\n");
    expect(progress.merge("today")).toBe("Checking the first source today");
    expect(progress.merge("today", { snapshot: true })).toBe("today");
    progress.reset();
    expect(progress.merge("new")).toBe("new");
  });

  it("reinterprets earlier prose when a split tag completes but keeps tags in code", () => {
    const progress = createReasoningProgressAccumulator();
    progress.merge("Checking the first source");
    progress.merge("<thi");
    expect(progress.merge("nk>inside")).toBe("inside");
    expect(progress.merge("</think>outside")).toBe("inside");
    progress.reset();
    progress.merge("Checking the first source ");
    expect(progress.merge("`<think>`")).toBe("Checking the first source `<think>`");
  });
});
