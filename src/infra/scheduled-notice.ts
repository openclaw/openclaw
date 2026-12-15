import { AsyncLocalStorage } from "node:async_hooks";

type PrepareNotice = (assertCurrent: () => void, source?: "transport") => Promise<void>;

export const scheduledNoticePreparations = new WeakMap<() => void, PrepareNotice>();

export const scheduledNoticeWrites = new WeakMap<() => void, () => Promise<void> | undefined>();

export const scheduledNoticeStarts = new WeakMap<
  (runId: string) => void,
  (runId: string, source?: "transport") => Promise<void>
>();

type PreparePrompt = (source?: "transport") => Promise<void>;
const prompts = new AsyncLocalStorage<{ runId: string; prepare: PreparePrompt }>();

export function withScheduledNoticePrompt<T>(
  runId: string,
  prepare: PreparePrompt | undefined,
  run: () => T,
): T {
  return prepare ? prompts.run({ runId, prepare }, run) : run();
}

export function scheduledNoticePrompt(runId: string) {
  const active = prompts.getStore();
  return active?.runId === runId ? active.prepare : undefined;
}
