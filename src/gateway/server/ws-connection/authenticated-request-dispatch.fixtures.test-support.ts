import { createEnteredGate } from "../../../agents/entered-gate.test-support.js";

export function createRequestGate(signal?: AbortSignal) {
  const enteredGate = createEnteredGate();
  const release = () => enteredGate.release();
  const cleanup = () => signal?.removeEventListener("abort", release);
  signal?.addEventListener("abort", release, { once: true });
  return {
    entered: enteredGate.entered,
    release,
    wait: enteredGate.wait,
    during: async (task: Promise<unknown>, inspect: () => void | Promise<void>, settled = task) => {
      try {
        await Promise.race([
          enteredGate.entered,
          task.then(() => {
            throw new Error("request settled before reaching its gate");
          }),
        ]);
        await inspect();
      } finally {
        release();
        await settled;
        cleanup();
      }
    },
  };
}
