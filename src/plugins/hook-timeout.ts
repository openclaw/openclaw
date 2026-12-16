import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";

export const withHookTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  optionsResult: { unref?: boolean } = {},
): Promise<T> => {
  void trackAsyncWork(() => promise).catch(() => {});
  return await raceWithTimeout(
    promise,
    timeoutMs,
    () => {
      throw new Error(`timed out after ${timeoutMs}ms`);
    },
    { ref: !optionsResult.unref },
  );
};
