import { describe, expect, it } from "vitest";
import { canSkipReconciledHistory } from "./chat-history.ts";

describe("automatic history reconciliation", () => {
  const settled = { healthy: true, terminal: true, pendingInputs: false, recovery: false };

  it("skips a redundant read after a delivered terminal on the current stream", () => {
    expect(canSkipReconciledHistory(settled)).toBe(true);
  });

  it.each([{ healthy: false }, { terminal: false }, { pendingInputs: true }, { recovery: true }])(
    "preserves recovery and custody when %j",
    (condition) => {
      expect(canSkipReconciledHistory({ ...settled, ...condition })).toBe(false);
    },
  );
});
