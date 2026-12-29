import { vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import * as sessionReads from "../config/sessions/session-entry-read-runtime.js";

export function holdNextCronCreatorRead() {
  const reading = createDeferred();
  const release = createDeferred();
  const read = sessionReads.withSessionEntriesFromStoresInWorker;
  const reads = vi
    .spyOn(sessionReads, "withSessionEntriesFromStoresInWorker")
    .mockImplementationOnce((inputs, consume, options) =>
      read(inputs, consume, {
        ...options,
        prepareConsume: async () => {
          await options?.prepareConsume?.();
          reading.resolve();
          await release.promise;
        },
      }),
    );
  return {
    reads,
    release: release.resolve,
    async waitFor(operation: Promise<unknown>, signal: AbortSignal) {
      await withinTest(
        Promise.race([
          reading.promise,
          operation.then(() => {
            throw new Error("Missing creator read");
          }),
        ]),
        signal,
      );
    },
  };
}
