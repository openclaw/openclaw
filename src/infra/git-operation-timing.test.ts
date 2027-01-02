import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
} from "./diagnostic-events.js";
import { startGitOperationTiming } from "./git-operation-timing.js";

it.each(["mutation", "caller", "unattributed"] as const)(
  "keeps the failed Git step distinct from total preparation and cleanup (%s abort)",
  (source) => {
    const key = Symbol.for("openclaw.worktreeRemovalDiagnostics");
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    const enabled = areDiagnosticsEnabledForProcess();
    let clock = 120_000;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
    try {
      Reflect.deleteProperty(globalThis, key);
      setDiagnosticsEnabledForProcess(true);
      const info = vi.fn();
      const timing = startGitOperationTiming("worktree-removal", { isEnabled: () => true, info })!;
      const caller = new AbortController();
      const lease = new AbortController();
      const mutation = AbortSignal.any([caller.signal, lease.signal]);
      const failure = new DOMException("Aborted", "AbortError");
      timing.markRemovalStage("preparation", "workspace");
      clock += 300;
      timing.markRemovalStage("preparation", "git");
      clock += 900;
      if (source !== "unattributed") {
        (source === "caller" ? caller : lease).abort(new Error("private signal reason"));
      }
      timing.markRemovalFailure(failure, caller.signal, mutation);
      timing.markRemovalStage("finalization");
      clock += 200;
      caller.abort();
      timing.markRemovalFailure(failure, caller.signal, mutation);
      timing.markRemovalStage();
      timing.finish("threw", failure);
      expect(info).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        expect.objectContaining({
          preparationStep: "git",
          preparationStepMs: 900,
          preparationMs: 1_200,
          bodyFinalizeMs: 200,
          durationMs: 1_400,
          preparationAbort: source,
        }),
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain("private signal reason");
    } finally {
      now.mockRestore();
      setDiagnosticsEnabledForProcess(enabled);
      if (previous) {
        Object.defineProperty(globalThis, key, previous);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  },
);
