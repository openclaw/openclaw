import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { truncateUtf16Safe, withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import type { CurrentDocumentPolicy } from "./cdp-page-session.js";
import { DEFAULT_AI_SNAPSHOT_MAX_CHARS, DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS } from "./constants.js";
import { BrowserActionError } from "./errors.js";
import { withPageDocumentRead } from "./pw-document-policy.js";
import {
  filterBrowserObservations,
  type BrowserObservationPolicy,
} from "./pw-observation-policy.js";
import type {
  BrowserConsoleMessage,
  BrowserNetworkRequest,
  BrowserPageError,
} from "./pw-session.js";
import { ensurePageState, getPageForTargetId } from "./pw-session.js";
import { withSnapshotFrameGuard } from "./pw-snapshot-page.js";
import { awaitActionWithAbort } from "./pw-tools-core.interactions.navigation.js";
import { toAIFriendlyError } from "./pw-tools-core.shared.js";

export async function getPageTextViaPlaywright(
  opts: CurrentDocumentPolicy & {
    cdpUrl: string;
    cdpPolicy: SsrFPolicy;
    targetId?: string;
    selector?: string;
    maxChars?: number;
    signal?: AbortSignal;
    attachTimeoutHint?: string;
  },
): Promise<{ text: string; truncated: boolean }> {
  const maxChars = Math.min(
    opts.maxChars ?? DEFAULT_AI_SNAPSHOT_MAX_CHARS,
    DEFAULT_AI_SNAPSHOT_MAX_CHARS,
  );
  const timeout = DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS;
  const controller = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  let phase: "attach" | "document" | "extract" = "attach";
  const read = async () => {
    signal.throwIfAborted();
    const page = await getPageForTargetId(opts);
    phase = "document";
    return await withPageDocumentRead(
      page,
      { ...opts, signal },
      async () =>
        await withSnapshotFrameGuard({
          page,
          frame: page.mainFrame(),
          signal,
          run: async (assertCurrent) => {
            phase = "extract";
            try {
              let effectiveSelector = opts.selector ?? "body";
              let locator = page.locator(effectiveSelector).first();
              if (!opts.selector) {
                for (const selector of ["article", "main"]) {
                  const candidate = page.locator(selector).first();
                  const count = await candidate.count();
                  signal.throwIfAborted();
                  if (count) {
                    effectiveSelector = selector;
                    locator = candidate;
                    break;
                  }
                }
              }
              try {
                // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- This action reads rendered text, not hidden DOM text.
                const text = await locator.innerText({ timeout: 0, signal });
                assertCurrent();
                return text;
              } catch (err) {
                if (opts.signal?.aborted) {
                  throw err;
                }
                throw toAIFriendlyError(err, effectiveSelector);
              }
            } finally {
              phase = "document";
            }
          },
        }),
    );
  };
  const text = await withTimeout(awaitActionWithAbort(read(), signal), timeout, {
    createError: () => {
      const error =
        phase === "extract"
          ? new BrowserActionError(
              `Page text extraction timed out after ${timeout}ms. ` +
                `Run a new snapshot to see current page elements, or try a different selector.`,
            )
          : phase === "document"
            ? new BrowserActionError(
                `Page text extraction timed out after ${timeout}ms while checking the current page document. ` +
                  `The tab did not answer; retry the read or take a new snapshot.`,
              )
            : new Error(
                `Page text extraction timed out after ${timeout}ms` +
                  (opts.attachTimeoutHint ? `. ${opts.attachTimeoutHint}` : ""),
              );
      controller.abort(error);
      return error;
    },
  });
  return { text: truncateUtf16Safe(text, maxChars), truncated: text.length > maxChars };
}

type ActivityOptions = BrowserObservationPolicy & {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  targetId?: string;
};

export async function getPageErrorsViaPlaywright(
  opts: ActivityOptions & {
    clear?: boolean;
  },
): Promise<{ errors: BrowserPageError[] }> {
  const page = await getPageForTargetId(opts);
  const state = ensurePageState(page);
  const errors = [...state.errors];
  if (opts.clear) {
    state.errors = [];
  }
  return { errors: await filterBrowserObservations(errors, opts) };
}

export async function getNetworkRequestsViaPlaywright(
  opts: ActivityOptions & {
    filter?: string;
    clear?: boolean;
  },
): Promise<{ requests: BrowserNetworkRequest[] }> {
  const page = await getPageForTargetId(opts);
  const state = ensurePageState(page);
  const raw = state.readNetworkRequests?.(opts.clear) ?? [];
  const filter = opts.filter?.trim();
  const requests = filter
    ? raw.filter((r) => r.url.includes(filter) || r.resourceType?.includes(filter))
    : raw;
  return { requests: await filterBrowserObservations(requests, opts) };
}

function consolePriority(level: string) {
  if (level === "error") {
    return 3;
  }
  if (level === "warn" || level === "warning") {
    return 2;
  }
  return level === "debug" ? 0 : 1;
}

export async function getConsoleMessagesViaPlaywright(
  opts: ActivityOptions & {
    level?: string;
  },
): Promise<BrowserConsoleMessage[]> {
  const page = await getPageForTargetId(opts);
  const state = ensurePageState(page);
  if (!opts.level) {
    return await filterBrowserObservations(state.console, opts);
  }
  const min = consolePriority(opts.level);
  return await filterBrowserObservations(
    state.console.filter((msg) => consolePriority(msg.type) >= min),
    opts,
  );
}
