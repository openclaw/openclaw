import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { SsrFBlockedError } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Page, Response } from "playwright-core";
import {
  assertBrowserNavigationAllowed,
  assertBrowserNavigationRedirectChainAllowed,
  assertBrowserNavigationResultAllowed,
  InvalidBrowserNavigationUrlError,
  type BrowserNavigationPolicyOptions,
  withBrowserNavigationPolicy,
} from "./navigation-guard.js";
import {
  closeConnectionScopedPageBrowser,
  markPageRefBlocked,
  markTargetBlocked,
  pageTargetInfo,
} from "./pw-session-connection.js";
import {
  installNavigationAuthorityFence,
  type NavigationDocumentRoute as Route,
  type NavigationDocumentRequest as Request,
} from "./pw-session-navigation-fence.js";
import { pageCloseClosesConnection } from "./pw-session-page-target.js";

export function isPolicyDenyNavigationError(err: unknown): boolean {
  return err instanceof SsrFBlockedError || err instanceof InvalidBrowserNavigationUrlError;
}

export async function quarantineBlockedNavigationTarget(opts: {
  cdpUrl: string;
  page: Page;
  targetId?: string;
}): Promise<void> {
  markPageRefBlocked(opts.cdpUrl, opts.page);
  const resolvedTargetId = (await pageTargetInfo(opts.page).catch(() => null))?.targetId ?? null;
  const fallbackTargetId = normalizeOptionalString(opts.targetId) ?? "";
  const targetIdToBlock = resolvedTargetId || fallbackTargetId;
  if (targetIdToBlock) {
    markTargetBlocked(opts.cdpUrl, targetIdToBlock);
  }
}

export async function closeBlockedNavigationTarget(opts: {
  cdpUrl: string;
  page: Page;
  targetId?: string;
}): Promise<void> {
  await quarantineBlockedNavigationTarget(opts);
  if (pageCloseClosesConnection(opts.page)) {
    const browser = opts.page.context().browser();
    if (browser) {
      await closeConnectionScopedPageBrowser(opts.cdpUrl, browser);
    }
  } else {
    await opts.page.close().catch(() => {});
  }
}

export async function assertPageNavigationCompletedSafely(
  opts: {
    cdpUrl: string;
    page: Page;
    response: Response | null;
    targetId?: string;
    signal?: AbortSignal;
  } & BrowserNavigationPolicyOptions,
): Promise<void> {
  const navigationPolicy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
    browserProxyMode: opts.browserProxyMode,
    assertNavigationCurrent: opts.assertNavigationCurrent,
    allowOperatorPages: opts.allowOperatorPages,
  });
  const policySignal = opts.signal ? { signal: opts.signal } : {};
  try {
    await assertBrowserNavigationRedirectChainAllowed({
      request: opts.response?.request(),
      ...navigationPolicy,
      ...policySignal,
    });
    await assertBrowserNavigationResultAllowed({
      url: opts.page.url(),
      ...navigationPolicy,
      ...policySignal,
    });
  } catch (err) {
    if (isPolicyDenyNavigationError(err)) {
      await quarantineBlockedNavigationTarget({
        cdpUrl: opts.cdpUrl,
        page: opts.page,
        targetId: opts.targetId,
      });
    }
    throw err;
  }
}

async function resumeRouteSafely(route: Route, method: "continue" | "fallback"): Promise<void> {
  try {
    await route[method]();
  } catch (err) {
    if (!(err instanceof Error && err.message.includes("Route is already handled"))) {
      throw err;
    }
  }
}

const sourcePreservedPolicyDenials = new WeakSet<object>();

export function wasBrowserNavigationSourcePreservedAfterPolicyDenial(err: unknown): boolean {
  return typeof err === "object" && err !== null && sourcePreservedPolicyDenials.has(err);
}

export type NavigationPolicyDeniedEvent =
  | { state: "detected"; error: unknown }
  | { state: "handled"; error: unknown; sourcePreserved: boolean }
  | { state: "subframe"; error: unknown };

export async function withPageNavigationRequestGuard<T>(
  opts: {
    action: (baselineUrl: string) => Promise<T>;
    onPolicyCheckStarted?: (check: Promise<void>) => void;
    onPolicyDenied?: (event: NavigationPolicyDeniedEvent) => void;
    page: Page;
    signal?: AbortSignal;
  } & BrowserNavigationPolicyOptions,
): Promise<T> {
  const navigationPolicy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
    browserProxyMode: opts.browserProxyMode,
    assertNavigationCurrent: opts.assertNavigationCurrent,
    standingSsrfPolicy: opts.standingSsrfPolicy,
  });
  if (
    !navigationPolicy.ssrfPolicy &&
    !navigationPolicy.browserProxyMode &&
    !navigationPolicy.assertNavigationCurrent
  ) {
    return await opts.action(opts.page.url());
  }

  const inFlight = new Set<Promise<void>>();
  let hasGuardError = false;
  let firstGuardError: unknown;
  let deniedDocumentCount = 0;
  let pendingDeniedDocumentCount = 0;
  let unpreservedDocumentCount = 0;
  let policyDeniedDetected = false;
  let lastNotifiedSourcePreserved: boolean | undefined;

  const recordGuardError = (err: unknown) => {
    if (hasGuardError) {
      if (!isPolicyDenyNavigationError(firstGuardError) && isPolicyDenyNavigationError(err)) {
        firstGuardError = err;
      }
      return;
    }
    hasGuardError = true;
    firstGuardError = err;
  };
  const emitPolicyDenied = (event: NavigationPolicyDeniedEvent) => {
    try {
      opts.onPolicyDenied?.(event);
    } catch {}
  };
  const updateSourcePreservation = (notify = true) => {
    if (typeof firstGuardError !== "object" || firstGuardError === null) {
      return;
    }
    let sourcePreserved: boolean | undefined;
    if (unpreservedDocumentCount > 0) {
      sourcePreserved = false;
    } else if (
      isPolicyDenyNavigationError(firstGuardError) &&
      deniedDocumentCount > 0 &&
      pendingDeniedDocumentCount === 0
    ) {
      sourcePreserved = true;
    }
    if (sourcePreserved === undefined) {
      sourcePreservedPolicyDenials.delete(firstGuardError);
      return;
    }
    if (sourcePreserved) {
      sourcePreservedPolicyDenials.add(firstGuardError);
    } else {
      sourcePreservedPolicyDenials.delete(firstGuardError);
    }
    if (notify && policyDeniedDetected && sourcePreserved !== lastNotifiedSourcePreserved) {
      lastNotifiedSourcePreserved = sourcePreserved;
      emitPolicyDenied({ state: "handled", error: firstGuardError, sourcePreserved });
    }
  };
  const notifyPolicyDeniedDetected = () => {
    if (policyDeniedDetected || !isPolicyDenyNavigationError(firstGuardError)) {
      return;
    }
    policyDeniedDetected = true;
    emitPolicyDenied({ state: "detected", error: firstGuardError });
  };
  const stopGuardedRoute = async (
    route: Route,
    preserveDocument: boolean,
    requestError: unknown,
  ) => {
    if (preserveDocument && isPolicyDenyNavigationError(requestError)) {
      deniedDocumentCount += 1;
      pendingDeniedDocumentCount += 1;
      try {
        await route.preserve();
        pendingDeniedDocumentCount -= 1;
        updateSourcePreservation();
        return;
      } catch {
        pendingDeniedDocumentCount -= 1;
      }
    }
    if (preserveDocument) {
      unpreservedDocumentCount += 1;
      updateSourcePreservation();
    }
    await route.abort().catch(() => {});
  };
  const assertCurrent = navigationPolicy.assertNavigationCurrent;
  const handleRoute = async (route: Route, request: Request) => {
    const preserveDocument = true;
    if (preserveDocument) {
      const topLevel = request.isTopLevel();
      let revocation: unknown;
      const policyCheck = assertBrowserNavigationAllowed({
        url: request.url(),
        ...navigationPolicy,
        ...(assertCurrent
          ? {
              assertNavigationCurrent: () => {
                try {
                  assertCurrent();
                } catch (err) {
                  revocation = err ?? new Error("navigation authority revoked");
                  throw err;
                }
              },
            }
          : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (topLevel) {
        try {
          opts.onPolicyCheckStarted?.(policyCheck);
        } catch {}
      }
      try {
        await policyCheck;
      } catch (err) {
        if (!topLevel && !opts.signal?.aborted && revocation === undefined) {
          if (isPolicyDenyNavigationError(err)) {
            emitPolicyDenied({ state: "subframe", error: err });
          }
          try {
            await route.preserve();
          } catch {
            await route.abort().catch(recordGuardError);
          }
          return;
        }
        const failure = revocation ?? err;
        recordGuardError(failure);
        notifyPolicyDeniedDetected();
        await stopGuardedRoute(route, true, failure);
        return;
      }
    }
    try {
      navigationPolicy.assertNavigationCurrent?.();
      await resumeRouteSafely(route, "fallback");
    } catch (err) {
      recordGuardError(err);
      await stopGuardedRoute(route, preserveDocument, err);
    }
  };
  const handler = (route: Route, request: Request) => {
    const operation = handleRoute(route, request).catch(async (err: unknown) => {
      recordGuardError(err);
      await stopGuardedRoute(route, true, err);
    });
    inFlight.add(operation);
    void operation.finally(() => inFlight.delete(operation));
    return operation;
  };

  let removeAuthorityFence: Awaited<ReturnType<typeof installNavigationAuthorityFence>> | undefined;
  let result: T | undefined;
  let actionFailed = false;
  let actionError: unknown;
  try {
    removeAuthorityFence = await installNavigationAuthorityFence(
      opts.page,
      navigationPolicy,
      (error) => {
        recordGuardError(error);
        notifyPolicyDeniedDetected();
        unpreservedDocumentCount += 1;
        updateSourcePreservation();
      },
      handler,
    );
    let baselineUrl = opts.page.url();
    await assertBrowserNavigationResultAllowed({
      url: baselineUrl,
      ...navigationPolicy,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const latestUrl = opts.page.url();
    if (latestUrl !== baselineUrl) {
      await assertBrowserNavigationResultAllowed({
        url: latestUrl,
        ...navigationPolicy,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      baselineUrl = latestUrl;
    }
    navigationPolicy.assertNavigationCurrent?.();
    result = await opts.action(baselineUrl);
  } catch (err) {
    actionFailed = true;
    actionError = err;
    if (isPolicyDenyNavigationError(err)) {
      recordGuardError(err);
      notifyPolicyDeniedDetected();
      unpreservedDocumentCount += 1;
      updateSourcePreservation();
    }
  }

  while (inFlight.size > 0) {
    await Promise.allSettled(inFlight);
  }
  const authorityCleanupError = await removeAuthorityFence?.({
    stopLoading: actionFailed || hasGuardError || opts.signal?.aborted,
  });
  const cleanupError = authorityCleanupError;

  if (hasGuardError) {
    updateSourcePreservation(false);
    throw toErrorObject(firstGuardError, "Non-Error thrown");
  }
  if (actionFailed) {
    throw toErrorObject(actionError, "Non-Error thrown");
  }
  if (cleanupError !== undefined) {
    throw toErrorObject(cleanupError, "Non-Error thrown");
  }
  return result as T;
}

export async function gotoPageWithNavigationGuard(
  opts: {
    cdpUrl: string;
    page: Page;
    url: string;
    timeoutMs: number;
    targetId?: string;
    signal?: AbortSignal;
    assertPageCurrent?: () => void | Promise<void>;
  } & BrowserNavigationPolicyOptions,
): Promise<Response | null> {
  const navigationPolicy = withBrowserNavigationPolicy(opts.ssrfPolicy, {
    browserProxyMode: opts.browserProxyMode,
    assertNavigationCurrent: opts.assertNavigationCurrent,
    standingSsrfPolicy: opts.standingSsrfPolicy,
    allowOperatorPages: opts.allowOperatorPages,
  });
  let blockedError: unknown = null;

  const handler = async (route: Route, request: Request) => {
    if (blockedError) {
      await route.abort().catch(() => {});
      return;
    }
    const requestKind = request.isTopLevel() ? "top-level" : "subframe";
    try {
      if (requestKind) {
        await assertBrowserNavigationAllowed({
          url: request.url(),
          ...navigationPolicy,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
      }
      navigationPolicy.assertNavigationCurrent?.();
    } catch (err) {
      if (opts.signal?.aborted) {
        await route.abort().catch(() => {});
        return;
      }
      if (isPolicyDenyNavigationError(err) || navigationPolicy.assertNavigationCurrent) {
        if (!isPolicyDenyNavigationError(err) || requestKind === "top-level") {
          blockedError = err;
        }
        await route.abort().catch(() => {});
        return;
      }
      throw err;
    }
    await resumeRouteSafely(route, "continue");
  };

  let removeAuthorityFence: Awaited<ReturnType<typeof installNavigationAuthorityFence>> | undefined;
  let response: Response | null = null;
  let navigationFailed = false;
  let navigationError: unknown;
  try {
    removeAuthorityFence = await installNavigationAuthorityFence(
      opts.page,
      navigationPolicy,
      (error) => {
        blockedError ??= error;
      },
      handler,
    );
    const assertion = opts.assertPageCurrent?.();
    if (assertion) {
      await assertion;
    }
    navigationPolicy.assertNavigationCurrent?.();
    response = await opts.page.goto(opts.url, { timeout: opts.timeoutMs });
  } catch (err) {
    navigationFailed = true;
    navigationError = err;
  }

  const authorityCleanupError = await removeAuthorityFence?.({ stopLoading: navigationFailed });
  const cleanupError = authorityCleanupError;
  if (blockedError) {
    if (isPolicyDenyNavigationError(blockedError)) {
      await closeBlockedNavigationTarget({
        cdpUrl: opts.cdpUrl,
        page: opts.page,
        targetId: opts.targetId,
      });
    }
    throw toErrorObject(blockedError, "Non-Error thrown");
  }
  if (navigationFailed) {
    throw navigationError;
  }
  if (cleanupError !== undefined) {
    throw toErrorObject(cleanupError, "Non-Error thrown");
  }
  return response;
}
