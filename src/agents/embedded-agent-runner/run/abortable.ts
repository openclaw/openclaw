import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { toErrorObject } from "../../../infra/errors.js";

const OPENCLAW_ABORTABLE_WRAPPER = Symbol.for("openclaw.abortable.wrapper");

export function isOpenClawAbortableWrapper(err: unknown): boolean {
  return err !== null && typeof err === "object" && OPENCLAW_ABORTABLE_WRAPPER in err;
}

export function createAbortableError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  const err = new Error(
    reason instanceof Error ? reason.message : "aborted",
    reason ? { cause: reason } : undefined,
  );
  return Object.assign(err, { name: "AbortError", [OPENCLAW_ABORTABLE_WRAPPER]: true });
}

export const RUN_LIVENESS_JOIN_TIMEOUT_MS = 120_000;

type RunLivenessJoinCompletion = { finish: (() => void) | undefined };

function finishRunLivenessJoin(completion: RunLivenessJoinCompletion): void {
  completion.finish?.();
}

export function joinWithRunLivenessDeadline(input: {
  joinWork: () => Promise<void> | void;
  runAbortSignal?: AbortSignal;
  timeoutMs?: number;
  onTimeout: () => void;
}): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = (reason: "settled" | "timeout" | "abort") => {
      if (!completion.finish) {
        return;
      }
      completion.finish = undefined;
      clearTimeout(timer);
      input.runAbortSignal?.removeEventListener("abort", onAbort);
      if (reason === "timeout") {
        input.onTimeout();
      }
      resolve();
    };
    const completion: RunLivenessJoinCompletion = { finish: () => finish("settled") };
    const onSettled = finishRunLivenessJoin.bind(undefined, completion);
    const onAbort = () => finish("abort");
    const timer = setTimeout(
      () => finish("timeout"),
      input.timeoutMs ?? resolveTimeoutMs("agents.run-liveness-join", RUN_LIVENESS_JOIN_TIMEOUT_MS),
    );
    timer.unref();
    if (input.runAbortSignal?.aborted) {
      finish("abort");
      return;
    }
    input.runAbortSignal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => input.joinWork())
      .then(onSettled, onSettled);
  });
}

export function abortable<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(createAbortableError(signal));
  }
  return racePromiseWithAbortSignal(
    () =>
      promise.catch((err: unknown) => {
        throw toErrorObject(err, "Non-Error rejection");
      }),
    signal,
    createAbortableError,
  );
}
