import { types } from "node:util";
import { clampTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";

export type FirstStreamEventTimeoutContext = {
  provider?: string;
  api?: string;
  model?: string;
  timeoutMs: number;
  stage?: "responses" | "completions";
  hint?: string;
  abort?: (reason: Error) => void;
  onTimeout?: (reason: Error) => void;
};

export type FirstStreamEventInternalOptions = {
  firstEventTimeoutMs?: number;
  abortFirstEventStream?: (reason: Error) => void;
  onFirstEventTimeout?: (reason: Error) => void;
};

export type FirstStreamEventAbortController = {
  signal: AbortSignal;
  abort: (reason: Error) => void;
  dispose: () => void;
};

export function getFirstStreamEventTimeoutMs(options: unknown): number | undefined {
  return (options as FirstStreamEventInternalOptions | undefined)?.firstEventTimeoutMs;
}

export function getFirstStreamEventTimeoutHandler(
  options: unknown,
): ((reason: Error) => void) | undefined {
  return (options as FirstStreamEventInternalOptions | undefined)?.onFirstEventTimeout;
}

function formatOptionalField(name: string, value: string | undefined): string {
  return value ? ` ${name}=${value}` : "";
}

export function createFirstStreamEventTimeoutError(context: FirstStreamEventTimeoutContext): Error {
  const stage = context.stage ? `${context.stage} ` : "";
  const details = [
    formatOptionalField("provider", context.provider),
    formatOptionalField("api", context.api),
    formatOptionalField("model", context.model),
  ].join("");
  return Object.assign(
    new Error(
      `${stage}HTTP stream opened but did not deliver a first SSE event within ${context.timeoutMs}ms after streaming headers (first-event timeout).${details}` +
        (context.hint ? ` ${context.hint}` : ""),
    ),
    { name: "FirstStreamEventTimeoutError" },
  );
}

export function createFirstStreamEventAbortController(
  parentSignal?: AbortSignal,
): FirstStreamEventAbortController {
  const controller = new AbortController();
  const abortFromParent = () => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal?.aborted) {
    abortFromParent();
  } else {
    parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  }
  return {
    signal: controller.signal,
    abort(reason: Error) {
      controller.abort(reason);
    },
    dispose() {
      parentSignal?.removeEventListener("abort", abortFromParent);
    },
  };
}

export function withFirstStreamEventTimeout<T>(
  stream: AsyncIterable<T>,
  context: FirstStreamEventTimeoutContext,
): AsyncIterable<T>;
export function withFirstStreamEventTimeout(
  stream: AsyncIterable<unknown>,
  context: FirstStreamEventTimeoutContext,
): AsyncIterable<unknown> {
  const timeoutMs = clampTimerTimeoutMs(context.timeoutMs);
  if (timeoutMs === undefined || context.timeoutMs <= 0) {
    return stream;
  }
  const timeoutContext = { ...context, timeoutMs };
  return {
    [Symbol.asyncIterator]() {
      type Result = IteratorResult<unknown, unknown>;
      let source: AsyncIterator<unknown, unknown> | undefined;
      let closed = false;
      let active: PromiseWithResolvers<Result>;
      let tail: PromiseWithResolvers<Result> | undefined;

      function enqueue(operation: () => void): Promise<Result> {
        const previous = tail;
        const request = Promise.withResolvers<Result>();
        tail = request;
        if (previous) {
          const start = () => {
            active = request;
            operation();
          };
          void previous.promise.then(start, start);
        } else {
          active = request;
          operation();
        }
        return request.promise;
      }

      function release() {
        if (active === tail) {
          tail = undefined;
        }
        return active;
      }

      function close() {
        if (!closed) {
          closed = true;
          void source?.return?.().catch(() => undefined);
        }
      }

      function fail(error: unknown) {
        let rejection = error;
        try {
          close();
        } catch (closeError) {
          rejection = closeError;
        }
        release().reject(rejection);
      }

      function finish(value?: unknown) {
        closed = true;
        release().resolve({ done: true, value });
      }

      async function readFirst(iterator: AsyncIterator<unknown, unknown>): Promise<Result> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await new Promise<Result>((resolve, reject) => {
            timer = setTimeout(() => {
              const timeoutError = createFirstStreamEventTimeoutError(timeoutContext);
              timeoutContext.onTimeout?.(timeoutError);
              reject(timeoutError);
              timeoutContext.abort?.(timeoutError);
            }, timeoutMs);
            timer.unref?.();
            void iterator.next().then(resolve, reject);
          });
        } finally {
          clearTimeout(timer);
        }
      }

      async function read() {
        if (closed) {
          finish();
          return;
        }
        try {
          let result: Result;
          if (source) {
            result = await source.next();
          } else {
            source = stream[Symbol.asyncIterator]();
            result = await readFirst(source);
          }
          if (result.done) {
            finish();
            return;
          }
          let value = result.value;
          if (types.isPromise(value)) {
            value = await value;
          } else if ((typeof value === "object" && value !== null) || typeof value === "function") {
            const then: unknown = Reflect.get(value, "then");
            if (typeof then === "function") {
              const receiver = value;
              const pending = Promise.withResolvers<unknown>();
              queueMicrotask(() => {
                try {
                  Reflect.apply(then, receiver, [pending.resolve, pending.reject]);
                } catch (error) {
                  pending.reject(error);
                }
              });
              value = await pending.promise;
            }
          }
          release().resolve({ done: false, value });
        } catch (error) {
          fail(error);
        }
      }
      const startRead = () => {
        void read();
      };

      async function end(value: unknown) {
        try {
          const resolved = await value;
          close();
          finish(resolved);
        } catch (error) {
          fail(error);
        }
      }

      const iterator: AsyncIteratorObject<unknown> = {
        [Symbol.asyncIterator]() {
          return this;
        },
        next() {
          return enqueue(startRead);
        },
        return(value) {
          return enqueue(() => {
            void end(value);
          });
        },
        throw(error) {
          return enqueue(() => fail(error));
        },
        async [Symbol.asyncDispose]() {
          await iterator.return?.();
        },
      };
      return iterator;
    },
  };
}
