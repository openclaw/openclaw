import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { Frame, Page } from "playwright-core";
import { BROWSER_ACTION_NAVIGATION_GRACE_MS } from "./act-policy.js";
import type { CurrentDocumentPolicy } from "./cdp-page-session.js";
import {
  assertBrowserNavigationResultAllowed,
  type BrowserNavigationPolicyOptions,
  withBrowserNavigationPolicy,
} from "./navigation-guard.js";
import {
  assertPageNavigationCompletedSafely,
  getPageForTargetId,
  isBrowserObservedDialogBlockedError,
  isPolicyDenyNavigationError,
  markObservedDialogsHandledRemotelyForPage,
  quarantineBlockedNavigationTarget,
  restoreRoleRefsForTarget,
  wasBrowserNavigationSourcePreservedAfterPolicyDenial,
  withPageNavigationRequestGuard,
} from "./pw-session.js";
import { toAIFriendlyError } from "./pw-tools-core.shared.js";

export type InteractionTargetOptions = CurrentDocumentPolicy & {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  browserFilesystemLocal?: boolean;
  uploadPathsFallbackOnPayloadLimit?: boolean;
  targetId?: string;
  assertCurrent?: () => void | Promise<void>;
};

export type NavigationTargetOptions = InteractionTargetOptions & BrowserNavigationPolicyOptions;
export type GuardedInteractionOptions = NavigationTargetOptions & {
  signal?: AbortSignal;
  /**
   * A frame the page loaded on its own had a document request denied during the
   * interaction. The guard cancels that request without failing the action; a
   * caller waiting on that frame (a download) decides for itself.
   */
  onSubframeDenied?: (error: unknown) => void;
};
export type ElementInteractionOptions = GuardedInteractionOptions & {
  ref?: string;
  selector?: string;
  timeoutMs?: number;
};

export class BrowserInteractionAuthorityError extends Error {
  constructor(error: unknown) {
    const cause = toErrorObject(error, "Browser interaction ended. Retry the action.");
    super(cause.message, { cause });
    this.name = "BrowserInteractionAuthorityError";
  }
}

export function assertInteractionCurrent(
  opts: Pick<InteractionTargetOptions, "assertCurrent">,
): void | Promise<void> {
  const reject = (error: unknown): never => {
    throw new BrowserInteractionAuthorityError(error);
  };
  try {
    const assertion = opts.assertCurrent?.();
    return assertion ? assertion.catch(reject) : undefined;
  } catch (error) {
    reject(error);
  }
}

export function interactionNavigationPolicy(
  opts: BrowserNavigationPolicyOptions,
): BrowserNavigationPolicyOptions {
  return withBrowserNavigationPolicy(opts.ssrfPolicy, {
    browserProxyMode: opts.browserProxyMode,
    assertNavigationCurrent: opts.assertNavigationCurrent,
    standingSsrfPolicy: opts.standingSsrfPolicy,
  });
}

export function hasInteractionNavigationPolicy(policy: BrowserNavigationPolicyOptions): boolean {
  return Boolean(policy.ssrfPolicy || policy.browserProxyMode);
}

type NavigationObservablePage = Pick<Page, "url" | "mainFrame" | "on" | "off">;

const pendingInteractionNavigationGuardCleanup = new WeakMap<Page, () => void>();

export async function getRestoredPageForTarget(opts: InteractionTargetOptions) {
  const page = await getPageForTargetId(opts);
  restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
  return page;
}

export function toFriendlyInteractionError(err: unknown, label: string): Error {
  return isBrowserObservedDialogBlockedError(err) || err instanceof BrowserInteractionAuthorityError
    ? err
    : toAIFriendlyError(err, label);
}

export function reconcileRemoteDialogAfterActionSettled(page: Page, signal?: AbortSignal): void {
  if (isBrowserObservedDialogBlockedError(signal?.reason)) {
    markObservedDialogsHandledRemotelyForPage(page, signal.reason.browserState.dialogs.pending);
  }
}

export function throwIfInteractionAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw toErrorObject(signal.reason ?? new Error("aborted"), "Non-Error rejection");
  }
}

function createPolicyAbortSignal(signal?: AbortSignal): {
  signal?: AbortSignal;
  cleanup: () => void;
} {
  if (!signal) {
    return { cleanup: () => {} };
  }
  const controller = new AbortController();
  const onAbort = () => {
    if (!isBrowserObservedDialogBlockedError(signal.reason)) {
      controller.abort(signal.reason);
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    onAbort();
  }
  return {
    signal: controller.signal,
    cleanup: () => signal.removeEventListener("abort", onAbort),
  };
}

export async function runGuardedPageInteraction<T>(
  page: Page,
  opts: GuardedInteractionOptions,
  action: () => Promise<T>,
): Promise<T> {
  return await awaitNavigationGuardedInteraction(
    {
      action,
      cdpUrl: opts.cdpUrl,
      page,
      ...interactionNavigationPolicy(opts),
      targetId: opts.targetId,
      assertCurrent: opts.assertCurrent,
      onSubframeDenied: opts.onSubframeDenied,
    },
    opts.signal,
    opts.signal,
    () => reconcileRemoteDialogAfterActionSettled(page, opts.signal),
  );
}

export async function runCancellablePageInteraction<T>(
  page: Page,
  opts: GuardedInteractionOptions,
  action: (signal: AbortSignal) => Promise<T>,
  errorLabel?: string,
): Promise<T> {
  const cancellation = new AbortController();
  const interruption = new AbortController();
  const onAbort = () => {
    const controller = isBrowserObservedDialogBlockedError(opts.signal?.reason)
      ? interruption
      : cancellation;
    controller.abort(opts.signal?.reason);
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) {
    onAbort();
  }
  try {
    const result = await awaitNavigationGuardedInteraction(
      {
        action: () => action(cancellation.signal),
        cdpUrl: opts.cdpUrl,
        page,
        ...interactionNavigationPolicy(opts),
        targetId: opts.targetId,
        assertCurrent: opts.assertCurrent,
        onSubframeDenied: opts.onSubframeDenied,
      },
      interruption.signal,
      opts.signal,
      () => reconcileRemoteDialogAfterActionSettled(page, opts.signal),
    );
    throwIfInteractionAborted(opts.signal);
    return result;
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "AbortError" &&
      error.cause === cancellation.signal.reason
    ) {
      throwIfInteractionAborted(cancellation.signal);
    }
    throw errorLabel === undefined ? error : toFriendlyInteractionError(error, errorLabel);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

function didCrossDocumentUrlChange(page: { url(): string }, previousUrl: string): boolean {
  const currentUrl = page.url();
  return currentUrl !== previousUrl && !isHashOnlyNavigation(currentUrl, previousUrl);
}

function isHashOnlyNavigation(currentUrl: string, previousUrl: string): boolean {
  if (currentUrl === previousUrl) {
    return false;
  }
  const prev = URL.parse(previousUrl);
  const curr = URL.parse(currentUrl);
  return Boolean(
    prev &&
    curr &&
    prev.origin === curr.origin &&
    prev.pathname === curr.pathname &&
    prev.search === curr.search,
  );
}

type ObservedDelayedNavigations = {
  mainFrameNavigated: boolean;
  subframes: string[];
};

export function createInteractionFrameListener(
  page: NavigationObservablePage,
  previousUrl: string,
  subframes: string[],
  onMainFrameNavigation: () => void,
): (frame: Frame) => void {
  return (frame) => {
    if (frame !== page.mainFrame()) {
      const frameUrl = frame.url();
      if (frameUrl.startsWith("http://") || frameUrl.startsWith("https://")) {
        subframes.push(frameUrl);
      }
    } else if (!isHashOnlyNavigation(page.url(), previousUrl)) {
      onMainFrameNavigation();
    }
  };
}

async function assertObservedInteractionNavigations(
  opts: {
    cdpUrl: string;
    page: Page;
    targetId?: string;
    observed: ObservedDelayedNavigations;
    signal?: AbortSignal;
  } & BrowserNavigationPolicyOptions,
  onNoMainFrameNavigation?: () => Promise<void>,
): Promise<void> {
  const navigationPolicy = interactionNavigationPolicy(opts);
  let subframeError: unknown;
  try {
    for (const frameUrl of opts.observed.subframes) {
      await assertBrowserNavigationResultAllowed({
        url: frameUrl,
        ...navigationPolicy,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    }
  } catch (err) {
    subframeError = err;
  }
  if (opts.observed.mainFrameNavigated) {
    await assertPageNavigationCompletedSafely({
      cdpUrl: opts.cdpUrl,
      page: opts.page,
      response: null,
      ...navigationPolicy,
      targetId: opts.targetId,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } else if (onNoMainFrameNavigation) {
    await onNoMainFrameNavigation();
  }
  if (subframeError) {
    throw toErrorObject(subframeError, "Non-Error thrown");
  }
}

function observeDelayedInteractionNavigation(
  page: Page,
  previousUrl: string,
  replacePending = false,
): Promise<ObservedDelayedNavigations | undefined> {
  if (didCrossDocumentUrlChange(page, previousUrl)) {
    return Promise.resolve({ mainFrameNavigated: true, subframes: [] });
  }
  if (replacePending) {
    pendingInteractionNavigationGuardCleanup.get(page)?.();
  }

  return new Promise((resolve) => {
    const subframes: string[] = [];
    const settle = (mainFrameNavigated: boolean) => {
      cleanup();
      resolve({ mainFrameNavigated, subframes });
    };
    const cancel = () => {
      cleanup();
      resolve(undefined);
    };
    const onFrameNavigated = createInteractionFrameListener(page, previousUrl, subframes, () =>
      settle(true),
    );
    const timeout = setTimeout(
      () => settle(didCrossDocumentUrlChange(page, previousUrl)),
      BROWSER_ACTION_NAVIGATION_GRACE_MS,
    );
    const cleanup = () => {
      clearTimeout(timeout);
      page.off("framenavigated", onFrameNavigated);
      if (pendingInteractionNavigationGuardCleanup.get(page) === cancel) {
        pendingInteractionNavigationGuardCleanup.delete(page);
      }
    };
    if (replacePending) {
      pendingInteractionNavigationGuardCleanup.set(page, cancel);
    }
    page.on("framenavigated", onFrameNavigated);
  });
}

async function assertInteractionNavigationCompletedSafely<T>(
  opts: {
    action: () => Promise<T>;
    cdpUrl: string;
    page: Page;
    previousUrl: string;
    targetId?: string;
    signal?: AbortSignal;
  } & BrowserNavigationPolicyOptions,
): Promise<T> {
  const navigationPolicy = interactionNavigationPolicy(opts);
  if (!hasInteractionNavigationPolicy(navigationPolicy)) {
    return await opts.action();
  }
  let navigatedDuringAction = false;
  const subframeNavigationsDuringAction: string[] = [];
  const onFrameNavigated = createInteractionFrameListener(
    opts.page,
    opts.previousUrl,
    subframeNavigationsDuringAction,
    () => {
      navigatedDuringAction = true;
    },
  );
  opts.page.on("framenavigated", onFrameNavigated);

  let result: T | undefined;
  let actionError: unknown = null;
  try {
    result = await opts.action();
  } catch (err) {
    actionError = err;
  } finally {
    opts.page.off("framenavigated", onFrameNavigated);
  }

  await assertObservedInteractionNavigations(
    {
      ...opts,
      observed: {
        mainFrameNavigated:
          navigatedDuringAction || didCrossDocumentUrlChange(opts.page, opts.previousUrl),
        subframes: subframeNavigationsDuringAction,
      },
    },
    async () => {
      const observed = await observeDelayedInteractionNavigation(
        opts.page,
        opts.previousUrl,
        !actionError,
      );
      if (observed) {
        try {
          await assertObservedInteractionNavigations({ ...opts, observed });
        } catch (error) {
          throw actionError ? error : toErrorObject(error, "Non-Error rejection");
        }
      }
    },
  );

  if (actionError) {
    throw toErrorObject(actionError, "Non-Error thrown");
  }
  return result as T;
}

export async function awaitActionWithAbort<T>(
  actionPromise: Promise<T>,
  signal?: AbortSignal,
  onActionResolvedAfterAbort?: () => void,
): Promise<T> {
  if (!signal) {
    return await actionPromise;
  }
  try {
    return await racePromiseWithAbortSignal(actionPromise, signal, ({ reason }) =>
      toErrorObject(reason ?? new Error("aborted"), "Non-Error rejection"),
    );
  } catch (err) {
    void actionPromise.then(
      () => onActionResolvedAfterAbort?.(),
      () => {},
    );
    throw err;
  }
}

async function awaitNavigationGuardedInteraction<T>(
  opts: {
    action: () => Promise<T>;
    cdpUrl: string;
    page: Page;
    targetId?: string;
    assertCurrent?: InteractionTargetOptions["assertCurrent"];
    onSubframeDenied?: GuardedInteractionOptions["onSubframeDenied"];
  } & BrowserNavigationPolicyOptions,
  interruptionSignal?: AbortSignal,
  signal?: AbortSignal,
  onActionResolvedAfterAbort?: () => void,
): Promise<T> {
  type PolicyCheckOutcome = { state: "allowed" } | { state: "failed"; error: unknown };
  const navigationPolicy = interactionNavigationPolicy(opts);
  const hasNavigationPolicy = hasInteractionNavigationPolicy(navigationPolicy);
  const { signal: policySignal, cleanup: cleanupPolicySignal } = createPolicyAbortSignal(signal);
  let observedPolicyError: unknown;
  const activePolicyChecks = new Set<Promise<PolicyCheckOutcome>>();
  let unsafeSourceQuarantine: Promise<void> | undefined;
  const quarantineUnsafeSource = () =>
    (unsafeSourceQuarantine ??= quarantineBlockedNavigationTarget({
      cdpUrl: opts.cdpUrl,
      page: opts.page,
      targetId: opts.targetId,
    }));
  const guardedAction = withPageNavigationRequestGuard({
    page: opts.page,
    ...navigationPolicy,
    ...(policySignal ? { signal: policySignal } : {}),
    onPolicyCheckStarted: (check) => {
      const tracked = check.then<PolicyCheckOutcome, PolicyCheckOutcome>(
        () => ({ state: "allowed" }),
        (error: unknown) => ({ state: "failed", error }),
      );
      activePolicyChecks.add(tracked);
      void tracked.then((outcome) => {
        if (outcome.state === "allowed") {
          activePolicyChecks.delete(tracked);
        }
      });
    },
    onPolicyDenied: (event) => {
      if (event.state === "subframe") {
        // A denied frame the page loaded on its own is cancelled by the guard
        // and never becomes this interaction's error.
        opts.onSubframeDenied?.(event.error);
        return;
      }
      observedPolicyError = event.error;
      if (event.state === "handled" && !event.sourcePreserved) {
        void quarantineUnsafeSource().catch(() => {});
      }
    },
    action: async (baselineUrl) => {
      let actionSettledAtMs: number | undefined;
      try {
        return await assertInteractionNavigationCompletedSafely({
          ...opts,
          signal: policySignal,
          action: async () => {
            try {
              const assertion = assertInteractionCurrent(opts);
              if (assertion) {
                await assertion;
              }
              throwIfInteractionAborted(signal);
              navigationPolicy.assertNavigationCurrent?.();
              return await opts.action();
            } finally {
              actionSettledAtMs = performance.now();
            }
          },
          previousUrl: baselineUrl,
        });
      } finally {
        if (hasNavigationPolicy && actionSettledAtMs !== undefined) {
          const elapsedMs = Math.max(0, performance.now() - actionSettledAtMs);
          const remainingMs = Math.max(0, BROWSER_ACTION_NAVIGATION_GRACE_MS - elapsedMs);
          if (remainingMs > 0) {
            await sleepWithAbort(remainingMs);
          }
          await assertPageNavigationCompletedSafely({
            cdpUrl: opts.cdpUrl,
            page: opts.page,
            response: null,
            ...navigationPolicy,
            targetId: opts.targetId,
            ...(policySignal ? { signal: policySignal } : {}),
          });
        }
      }
    },
  }).catch(async (err: unknown) => {
    if (
      isPolicyDenyNavigationError(err) &&
      !wasBrowserNavigationSourcePreservedAfterPolicyDenial(err)
    ) {
      await quarantineUnsafeSource();
    }
    throw err;
  });
  try {
    return await awaitActionWithAbort(
      guardedAction,
      interruptionSignal,
      onActionResolvedAfterAbort,
    );
  } catch (err) {
    if (observedPolicyError === undefined && activePolicyChecks.size > 0) {
      const outcomes = await Promise.all(activePolicyChecks);
      observedPolicyError = outcomes.find(
        (outcome): outcome is Extract<PolicyCheckOutcome, { state: "failed" }> =>
          outcome.state === "failed" && isPolicyDenyNavigationError(outcome.error),
      )?.error;
    }
    if (observedPolicyError !== undefined) {
      await guardedAction;
      throw toErrorObject(observedPolicyError, "Non-Error thrown");
    }
    throw err;
  } finally {
    cleanupPolicySignal();
  }
}
