import {
  CodeModeHeadlessAbortError,
  CodeModeHeadlessTimeoutError,
} from "../agents/code-mode-errors.js";

const MIN_TRIGGER_PREPARATION_TIMEOUT_MS = 120_000;

/** An evaluation deadline releases only that borrow; preparation owns its own expiry. */
export function watchCronTriggerPreparation(
  preparation: AbortController,
  promise: Promise<unknown>,
  { cancelSignal, wallClockMs }: { cancelSignal?: AbortSignal; wallClockMs: number },
  retire: () => void,
) {
  const cancel = () => {
    preparation.abort(new CodeModeHeadlessAbortError());
    retire();
  };
  const timer = setTimeout(
    () => {
      preparation.abort(new CodeModeHeadlessTimeoutError("cron script preparation timed out"));
      retire();
    },
    Math.max(MIN_TRIGGER_PREPARATION_TIMEOUT_MS, wallClockMs),
  );
  timer.unref();
  cancelSignal?.addEventListener("abort", cancel, { once: true });
  if (cancelSignal?.aborted) {
    cancel();
  }
  void promise.catch(retire).finally(() => {
    clearTimeout(timer);
    cancelSignal?.removeEventListener("abort", cancel);
  });
}

/** A cached runtime retires immediately but releases its workspace after its last evaluation. */
export function createCronTriggerRuntimeLifetime() {
  let runtime: { [Symbol.dispose]?: () => void } | undefined;
  let users = 0;
  let retired = false;
  const dispose = () => {
    if (!retired || users > 0) {
      return;
    }
    const owned = runtime;
    runtime = undefined;
    owned?.[Symbol.dispose]?.();
  };
  return {
    publish(prepared: { [Symbol.dispose]?: () => void }) {
      runtime = prepared;
      dispose();
    },
    async borrow<T>(promise: Promise<T>, scope: { wait<U>(promise: Promise<U>): Promise<U> }) {
      users += 1;
      let active = true;
      const release = () => {
        if (active) {
          active = false;
          users -= 1;
          dispose();
        }
      };
      try {
        return { runtime: await scope.wait(promise), release };
      } catch (error) {
        release();
        throw error;
      }
    },
    retire() {
      retired = true;
      dispose();
    },
  };
}
