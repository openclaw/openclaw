import type { ApiClientOptions } from "grammy";
import { collectErrorGraphCandidates, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import type { Dispatcher } from "undici";

const requestAuthority = Symbol("telegram.requestAuthority");
const requestStartObserver = Symbol("telegram.requestStartObserver");
type RequestAuthority = {
  [requestAuthority]?: () => void;
  [requestStartObserver]?: () => void;
};
type TelegramClientFetch = NonNullable<ApiClientOptions["fetch"]>;
type RequestInitWithDispatcher = RequestInit & { dispatcher?: Dispatcher };

/** Distinguish a local rejection from a network error wrapped by grammY. */
class TelegramRequestAuthorityError extends Error {
  // Network classifiers must not treat the owner's rejection as a transport cause.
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

/** Keep the selected transport and guard every request, including Undici's HTTP 421 retry. */
export function bindTelegramTransportAuthority(
  fetchImpl: typeof fetch,
  assertCurrent: (() => void) | undefined,
  onRequestStart?: () => void,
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
    if (!assertCurrent && !effect.active && !onRequestStart) {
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
          const wrappedHandler = onRequestStart
            ? {
                ...handler,
                onRequestStart(
                  dispatchController: Parameters<NonNullable<typeof handler.onRequestStart>>[0],
                  context: Parameters<NonNullable<typeof handler.onRequestStart>>[1],
                ) {
                  try {
                    onRequestStart();
                  } catch (error) {
                    const refusal =
                      findTelegramRequestAuthorityError(error) ??
                      new TelegramRequestAuthorityError(error);
                    dispatchController.abort(refusal);
                    return;
                  }
                  handler.onRequestStart?.call(this, dispatchController, context);
                },
              }
            : handler;
          void effect
            .initiate(() => {
              signal.throwIfAborted();
              assertTelegramRequestAuthority(assertCurrent);
              initiated = true;
              return dispatch(options, wrappedHandler);
            })
            .catch((error: unknown) => {
              const refusal = initiated
                ? toErrorObject(error, "Telegram dispatch failed")
                : (findTelegramRequestAuthorityError(error) ??
                  new TelegramRequestAuthorityError(error));
              // Fetch owns rejection and unread upload cleanup before dispatch starts.
              controller.abort(refusal);
            });
          return true;
        }),
      };
    }
    const request = () => {
      assertTelegramRequestAuthority(assertCurrent);
      if (!dispatcher) {
        assertTelegramRequestAuthority(onRequestStart);
      }
      return fetchImpl(input, requestInit);
    };
    return (dispatcher ? effect.run(request) : effect.initiate(request)).catch((error: unknown) => {
      // Restore our rejection before transport or grammY classifies the fetch error.
      throw findTelegramRequestAuthorityError(error) ?? error;
    });
  };
}

/** Keep operation authority off the shared client's cached fetch options. */
export function bindTelegramRequestAuthority(
  fetchImpl: TelegramClientFetch,
  assertCurrent: (() => void) | undefined,
  onRequestStart?: () => void,
): TelegramClientFetch {
  const effect = captureEffectAuthority();
  const guardedFetch = (
    input: Parameters<TelegramClientFetch>[0],
    init?: Parameters<TelegramClientFetch>[1],
  ) => {
    const guardedInit = {
      ...init,
      ...(assertCurrent ? { [requestAuthority]: assertCurrent } : {}),
      ...(onRequestStart ? { [requestStartObserver]: onRequestStart } : {}),
    };
    return effect.run(() => fetchImpl(input, guardedInit));
  };
  return Object.assign(guardedFetch, fetchImpl);
}

export function getTelegramRequestAuthority(init: object | undefined): (() => void) | undefined {
  // SAFETY: Only bindTelegramRequestAuthority writes this module-private symbol.
  return (init as RequestAuthority | undefined)?.[requestAuthority];
}

export function getTelegramRequestStartObserver(
  init: object | undefined,
): (() => void) | undefined {
  return (init as RequestAuthority | undefined)?.[requestStartObserver];
}

/** The private callback travels between our retry layers, never to the HTTP client. */
export function withoutTelegramRequestAuthority<T extends object>(
  init: T | undefined,
): T | undefined {
  if (!init || (!(requestAuthority in init) && !(requestStartObserver in init))) {
    return init;
  }
  const requestInit: T &
    Partial<Record<typeof requestAuthority | typeof requestStartObserver, unknown>> = { ...init };
  delete requestInit[requestAuthority];
  delete requestInit[requestStartObserver];
  return requestInit;
}
