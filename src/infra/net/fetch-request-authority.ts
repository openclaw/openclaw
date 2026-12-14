import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { AsyncContext } from "../../shared/async-context.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";

type RequestAuthority = { assertCurrent: () => void; beforeRequest?: () => void };

const requestAuthority = new AsyncContext<RequestAuthority>(
  Symbol.for("openclaw.guardedFetchRequestAuthority"),
);

export function hasGuardedFetchBeforeRequest(): boolean {
  return requestAuthority.getStore()?.beforeRequest !== undefined;
}

export function captureGuardedFetchRequestAuthority(): (() => void) | undefined {
  const authority = requestAuthority.getStore();
  return authority
    ? () => {
        authority.assertCurrent();
        authority.beforeRequest?.();
      }
    : undefined;
}

export function runInDetachedGuardedFetchContext<T>(run: () => T): T {
  const authority = requestAuthority.getStore();
  return runInDetachedAsyncContext(() =>
    authority ? requestAuthority.run(authority, run) : run(),
  );
}

function invokeSynchronousGuard(guard: (() => void) | undefined): void {
  const result: unknown = guard?.();
  if (isPromiseLike(result)) {
    void Promise.resolve(result).catch(() => undefined);
    throw new TypeError("Guarded request authority must be synchronous.");
  }
}

export function withGuardedFetchBeforeRequest<T>(
  beforeRequest: (() => void) | undefined,
  run: () => T,
): T {
  if (!beforeRequest) {
    return run();
  }
  const inherited = requestAuthority.getStore();
  return requestAuthority.run(
    {
      assertCurrent: () => inherited?.assertCurrent(),
      beforeRequest: () => {
        inherited?.beforeRequest?.();
        invokeSynchronousGuard(beforeRequest);
      },
    },
    run,
  );
}

function createRequestAuthority(source: {
  assertCurrent: (() => void) | undefined;
  beforeRequest: (() => void) | undefined;
  inherited: RequestAuthority | undefined;
}) {
  let active = true;
  const assertAuthority = () => {
    source.inherited?.assertCurrent();
    if (!active) {
      throw new Error("The guarded request ended. Start a new request to retry.");
    }
    invokeSynchronousGuard(source.assertCurrent);
  };
  return {
    assertCurrent: assertAuthority,
    beforeRequest:
      source.beforeRequest || source.inherited?.beforeRequest
        ? () => {
            source.inherited?.beforeRequest?.();
            invokeSynchronousGuard(source.beforeRequest);
          }
        : undefined,
    close() {
      active = false;
      source.inherited = undefined;
      source.assertCurrent = undefined;
      source.beforeRequest = undefined;
    },
  };
}

export async function withGuardedFetchRequestAuthority<T>(
  assertCurrent: (() => void) | undefined,
  run: (assertCurrent: (() => void) | undefined) => Promise<T>,
  beforeRequest?: () => void,
): Promise<T> {
  const inherited = requestAuthority.getStore();
  if (!assertCurrent && !beforeRequest && !inherited) {
    return await run(undefined);
  }
  const authority = createRequestAuthority({ assertCurrent, beforeRequest, inherited });
  try {
    authority.assertCurrent();
    return await requestAuthority.run(authority, () => run(authority.assertCurrent));
  } finally {
    authority.close();
  }
}
