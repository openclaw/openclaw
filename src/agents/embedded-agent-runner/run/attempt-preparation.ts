import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { measureEmbeddedAgentPreparation } from "./preparation-timing.js";

let nextPreparationStart = Promise.resolve();
const MAX_PREPARATION_STARTS_PER_SLICE = 16;
const PREPARATION_SLICE_MS = 8;
let preparationStarts = MAX_PREPARATION_STARTS_PER_SLICE;
let preparationSyncMs = 0;

export function createEmbeddedAttemptPreparation(options: {
  config?: OpenClawConfig;
  assertCurrent: () => void;
}) {
  return async <T>(stage: string, run: () => Promise<T> | T): Promise<T> => {
    nextPreparationStart = nextPreparationStart.then(async () => {
      if (
        preparationStarts >= MAX_PREPARATION_STARTS_PER_SLICE ||
        preparationSyncMs >= PREPARATION_SLICE_MS
      ) {
        await yieldToEventLoop();
        preparationStarts = 0;
        preparationSyncMs = 0;
      }
      preparationStarts++;
    });
    await nextPreparationStart;
    const startedAt = performance.now();
    try {
      options.assertCurrent();
      return measureEmbeddedAgentPreparation(stage, run, { config: options.config });
    } finally {
      preparationSyncMs += performance.now() - startedAt;
    }
  };
}
