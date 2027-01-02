import { AsyncLocalStorage } from "node:async_hooks";

type PrepareNotice = (assertCurrent: () => void, source?: "transport") => Promise<void>;

export const scheduledNoticeStores = new WeakMap<
  () => void,
  {
    prepare: (
      keys: readonly string[],
      assertCurrent: () => void,
      transportAtMs?: number,
    ) => Promise<void>;
    restore: (keys: readonly string[], assertCurrent: () => void) => Promise<void | false>;
  }
>();

export const scheduledNoticeBatches = new WeakMap<
  () => void,
  {
    markExposure: PrepareNotice;
    restoreUnsubmitted: () => Promise<number | undefined>;
  }
>();

export const scheduledNoticePreparations = new WeakMap<() => void, PrepareNotice>();

export const scheduledNoticeWrites = new WeakMap<() => void, () => Promise<void> | undefined>();

type PreparePrompt = (source?: "transport", readerSignal?: AbortSignal) => Promise<void>;

export const scheduledNoticeStarts = new WeakMap<
  (runId: string) => void,
  (runId: string, ...args: Parameters<PreparePrompt>) => Promise<void>
>();

const prompts = new AsyncLocalStorage<ReadonlyMap<string, PreparePrompt>>();

export function withScheduledNoticePrompt<T>(
  runId: string,
  prepare: PreparePrompt | undefined,
  run: () => T,
): T {
  return prepare ? prompts.run(new Map([[runId, prepare]]), run) : run();
}

export function scheduledNoticePrompt(runId: string | undefined, readerSignal?: AbortSignal) {
  const prepare = runId ? prompts.getStore()?.get(runId) : undefined;
  return prepare && readerSignal
    ? (source?: "transport") => prepare(source, readerSignal)
    : prepare;
}
