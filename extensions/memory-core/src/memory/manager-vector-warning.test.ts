// Memory Core tests cover manager vector warning plugin behavior.
import { describe, expect, it, vi } from "vitest";
import { logMemoryVectorDegradedWrite } from "./manager-vector-warning.js";

const degraded = {
  vectorEnabled: true,
  vectorReady: false,
  chunkCount: 3,
  warningShown: false,
};

describe("memory vector degradation warnings", () => {
  it("emits the degraded warning only once for a manager", () => {
    const warn = vi.fn();

    const write = { ...degraded, loadError: "load failed", warn };
    const first = logMemoryVectorDegradedWrite(write);
    const second = logMemoryVectorDegradedWrite({ ...write, chunkCount: 2, warningShown: first });

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "memory_index_chunks_vec not updated — sqlite-vec unavailable: load failed. Vector recall degraded. Further duplicate warnings suppressed.",
    );
  });

  it("blames embedding readiness when sqlite-vec loaded but no dimensions resolved", () => {
    const warn = vi.fn();

    const shown = logMemoryVectorDegradedWrite({ ...degraded, warn });

    expect(shown).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "memory_index_chunks_vec not updated — semantic vector embeddings unavailable — no vector dimensions resolved. Vector recall degraded. Further duplicate warnings suppressed.",
    );
  });

  it("skips the warning when vector writes are available", () => {
    const warn = vi.fn();

    const shown = logMemoryVectorDegradedWrite({
      ...degraded,
      vectorReady: true,
      chunkCount: 1,
      warn,
    });

    expect(shown).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
