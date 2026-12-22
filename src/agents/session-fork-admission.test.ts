import { expect, it, vi } from "vitest";
import { withForkAdmission } from "./session-fork-admission.js";
it.each(["entry", "pin", "markRunning", "runtime", "success"] as const)(
  "closes a fork admission exactly once: %s",
  async (stage) => {
    const close = vi.fn();
    const cleanup = vi.fn();
    const failure = new Error(stage);
    const result = withForkAdmission({ close }, cleanup, async (registered) => {
      for (const step of ["entry", "pin", "markRunning"]) {
        if (step === stage) {
          throw failure;
        }
      }
      registered();
      if (stage === "runtime") {
        throw failure;
      }
      return "done";
    });
    if (stage === "success") {
      await expect(result).resolves.toBe("done");
    } else {
      await expect(result).rejects.toBe(failure);
    }
    expect(close).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledTimes(stage === "runtime" || stage === "success" ? 1 : 0);
  },
);
