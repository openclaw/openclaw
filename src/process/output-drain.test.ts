import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { drainProcessOutput } from "./output-drain.js";

type WriteCallback = BufferEncoding | ((error: Error | null | undefined) => void) | undefined;

it("waits for stderr to finish after stdout reports a write error", async () => {
  let finishStderr: (() => void) | undefined;
  const out = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((_chunk, callback: WriteCallback) => {
      if (typeof callback === "function") {
        callback(new Error("fixture output closed"));
      }
      return false;
    });
  const err = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((_chunk, callback: WriteCallback) => {
      if (typeof callback === "function") {
        finishStderr = () => callback(null);
      }
      return false;
    });
  const confirmed = vi.fn();
  const unconfirmed = vi.fn();
  try {
    drainProcessOutput(confirmed, unconfirmed);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  await nextTurn();
  expect(unconfirmed).not.toHaveBeenCalled();
  expect(finishStderr).toBeDefined();
  finishStderr?.();
  await nextTurn();
  expect(confirmed).not.toHaveBeenCalled();
  expect(unconfirmed).toHaveBeenCalledOnce();
});
