import { AsyncLocalStorage } from "node:async_hooks";
import type { ApiClientOptions } from "grammy";
import { collectErrorGraphCandidates, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import type { Dispatcher } from "undici";

type TelegramRequestAuthorityScope = {
  assertCurrent?: () => void;
  onAmbiguousAttempt?: () => void;
};
const requestAuthority = Symbol("telegram.requestAuthority");
const scopedRequestAuthority = new AsyncLocalStorage<TelegramRequestAuthorityScope>();
type RequestAuthority = { [requestAuthority]?: () => void };
type TelegramClientFetch = NonNullable<ApiClientOptions["fetch"]>;
type RequestInitWithDispatcher = RequestInit & { dispatcher?: Dispatcher };

class TelegramRequestAuthorityError extends Error {
  constructor(readonly originalError: unknown) {
    super("Telegram request authority rejected");
  }
}

export function findTelegramRequestAuthorityError(
  error: unknown,
): TelegramRequestAuthorityError | undefined {
  return collectErrorGraphCandidates(error, (current) => [current.cause, current.error]).find(
    (candidate) => candidate instanceof TelegramRequestAuthorityError,
  );
}

export function assertTelegramRequestAuthority(assertCurrent: (() => void) | undefined): void {
  try {
    assertCurrent?.();
  } catch (error) {
    throw new TelegramRequestAuthorityError(error);
  }
}

export function bindTelegramTransportAuthority(
  fetchImpl: typeof fetch,
  assertCurrent: (() => void) | undefined,
): (
  input: RequestInfo | URL,
  init?: RequestInit,
  defaultDispatcher?: Dispatcher,
) => Promise<Response> {
  const effect = captureEffectAuthority();
  return (input, init, defaultDispatcher) => {
    // SAFETY: Caller-provided transport dispatchers follow Undici's Dispatcher contract.
    const callerDispatcher = (init as RequestInitWithDispatcher | undefined)?.dispatcher;
    let requestInit: RequestInitWithDispatcher | undefined = withoutTelegramRequestAuthority(init);
    if (!callerDispatcher && defaultDispatcher) {
      requestInit = { ...requestInit, dispatcher: defaultDispatcher };
    }
    if (!assertCurrent && !effect.active) {
      return fetchImpl(input, requestInit);
    }
    assertTelegramRequestAuthority(assertCurrent);
    const dispatcher = callerDispatcher ?? defaultDispatcher;
    if (dispatcher) {
      const controller = new AbortController();
      const callerSignal =
        init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
      const signal = callerSignal
        ? AbortSignal.any([callerSignal, controller.signal])
        : controller.signal;
      requestInit = {
        ...requestInit,
        signal,
        dispatcher: dispatcher.compose((dispatch) => (options, handler) => {
          let initiated = false;
          void effect
            .initiate(() => {
              signal.throwIfAborted();
              assertTelegramRequestAuthority(assertCurrent);
              initiated = true;
              return dispatch(options, handler);
            })
            .catch((error: unknown) => {
              const refusal = initiated
                ? toErrorObject(error, "Telegram dispatch failed")
                : (findTelegramRequestAuthorityError(error) ??
                  new TelegramRequestAuthorityError(error));
              controller.abort(refusal);
            });
          return true;
        }),
      };
    }
    const request = () => {
      assertTelegramRequestAuthority(assertCurrent);
      return fetchImpl(input, requestInit);
    };
    return (dispatcher ? effect.run(request) : effect.initiate(request)).catch((error: unknown) => {
      throw findTelegramRequestAuthorityError(error) ?? error;
    });
  };
}

export function bindTelegramRequestAuthority(
  fetchImpl: TelegramClientFetch,
  assertCurrent: () => void,
): TelegramClientFetch {
  const effect = captureEffectAuthority();
  const guardedFetch = (
    input: Parameters<TelegramClientFetch>[0],
    init?: Parameters<TelegramClientFetch>[1],
  ) => {
    const guardedInit = { ...init, [requestAuthority]: assertCurrent };
    return effect.run(() => fetchImpl(input, guardedInit));
  };
  return Object.assign(guardedFetch, fetchImpl);
}

export function markTelegramRequestAmbiguousAttempt(): void {
  scopedRequestAuthority.getStore()?.onAmbiguousAttempt?.();
}

export function runWithTelegramRequestAuthority<T>(
  assertCurrent: (() => void) | undefined,
  run: () => Promise<T>,
  options?: { onAmbiguousAttempt?: () => void },
): Promise<T> {
  const onAmbiguousAttempt = options?.onAmbiguousAttempt;
  if (!assertCurrent && !onAmbiguousAttempt) {
    return run();
  }
  const outer = scopedRequestAuthority.getStore();
  const combinedAssert =
    outer?.assertCurrent && assertCurrent
      ? () => {
          outer.assertCurrent?.();
          assertCurrent();
        }
      : (assertCurrent ?? outer?.assertCurrent);
  const combinedOnAmbiguous =
    outer?.onAmbiguousAttempt && onAmbiguousAttempt
      ? () => {
          outer.onAmbiguousAttempt?.();
          onAmbiguousAttempt();
        }
      : (onAmbiguousAttempt ?? outer?.onAmbiguousAttempt);
  return scopedRequestAuthority.run(
    {
      ...(combinedAssert ? { assertCurrent: combinedAssert } : {}),
      ...(combinedOnAmbiguous ? { onAmbiguousAttempt: combinedOnAmbiguous } : {}),
    },
    run,
  );
}

export function getTelegramRequestAuthority(init: object | undefined): (() => void) | undefined {
  // SAFETY: Only bindTelegramRequestAuthority writes this module-private symbol.
  const initAuthority = (init as RequestAuthority | undefined)?.[requestAuthority];
  const scopedAuthority = scopedRequestAuthority.getStore()?.assertCurrent;
  if (initAuthority && scopedAuthority && initAuthority !== scopedAuthority) {
    return () => {
      initAuthority();
      scopedAuthority();
    };
  }
  return initAuthority ?? scopedAuthority;
}

export function withoutTelegramRequestAuthority<T extends object>(
  init: T | undefined,
): T | undefined {
  if (!init || !(requestAuthority in init)) {
    return init;
  }
  const requestInit: T & Partial<Record<typeof requestAuthority, unknown>> = { ...init };
  delete requestInit[requestAuthority];
  return requestInit;
}
