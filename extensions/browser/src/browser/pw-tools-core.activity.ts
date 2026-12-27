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

export async function getPageTextViaPlaywright(
  opts: CurrentDocumentPolicy & {
    cdpUrl: string;
    cdpPolicy: SsrFPolicy;
    targetId?: string;
    selector?: string;
    maxChars?: number;
    signal?: AbortSignal;
  },
): Promise<{ text: string; truncated: boolean }> {
  const maxChars = Math.min(
    opts.maxChars ?? DEFAULT_AI_SNAPSHOT_MAX_CHARS,
    DEFAULT_AI_SNAPSHOT_MAX_CHARS,
  );
  const timeout = DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS;
  const deadline = performance.now() + timeout;
  const controller = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  let phase: "attach" | "document-check" | "default-lookup" | "selector" = "attach";
  const deadlineError = () => {
    if (phase === "selector") {
      return new BrowserActionError(
        `Page text extraction timed out after ${timeout}ms${
          opts.selector ? ` waiting for selector ${JSON.stringify(opts.selector)}` : ""
        }. Take a fresh snapshot${opts.selector ? " or try another selector" : ""}.`,
      );
    }
    if (phase === "attach") {
      return new Error(
        `Page text extraction timed out after ${timeout}ms while attaching to the browser page ` +
          "(Playwright attach did not complete). Check that the browser/CDP endpoint is running " +
          "and reachable; if this is a sandboxed session, check that the sandbox browser is running.",
      );
    }
    if (phase === "default-lookup") {
      return new Error(
        `Page text extraction timed out after ${timeout}ms while looking up the default ` +
          "text element (the article/main lookup did not complete). Check that the " +
          "browser/CDP endpoint is running and reachable; if this is a sandboxed " +
          "session, check that the sandbox browser is running.",
      );
    }
    return new Error(
      `Page text extraction timed out after ${timeout}ms while checking the current document ` +
        "(the committed-document check did not complete). Retry the read; if it keeps timing " +
        "out, check that the browser/CDP endpoint is running and reachable.",
    );
  };
  const read = async () => {
    signal.throwIfAborted();
    const page = await getPageForTargetId(opts);
    phase = "document-check";
    return await withPageDocumentRead(
      page,
      { ...opts, signal },
      async () =>
        await withSnapshotFrameGuard({
          page,
          frame: page.mainFrame(),
          signal,
          run: async (assertCurrent) => {
            let locator = page.locator(opts.selector ?? "body").first();
            if (!opts.selector) {
              phase = "default-lookup";
              for (const selector of ["article", "main"]) {
                const candidate = page.locator(selector).first();
                const count = await candidate.count();
                signal.throwIfAborted();
                if (count) {
                  locator = candidate;
                  break;
                }
              }
            }
            phase = "selector";
            let text: string;
            try {
              // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- This action reads rendered text, not hidden DOM text.
              text = await locator.innerText({
                timeout: Math.max(1, deadline - performance.now()),
                signal,
              });
            } catch (error) {
              const timedOut = error instanceof Error && error.name === "TimeoutError";
              if (timedOut && !opts.signal?.aborted) {
                throw deadlineError();
              }
              const detail =
                error instanceof Error ? (error.message.split("\n", 1)[0]?.trim() ?? "") : "";
              if (
                opts.selector &&
                (/\b(?:unsupported|unexpected) token\b.*\bwhile parsing (?:css )?selector\b/i.test(
                  detail,
                ) ||
                  // Playwright's top-level CSS list check (e.g. a numeric or string
                  // list entry like `123, #timeout`) reports only this generic
                  // diagnostic, echoing the exact selector. Require that echo plus
                  // the parser's escape advice so a browser failure whose call log
                  // merely mentions the selector is not reclassified as bad input.
                  detail.includes(
                    `while parsing css selector "${opts.selector}". Did you mean to CSS.escape it?`,
                  ))
              ) {
                const separator = /[.!?]$/.test(detail) ? " " : ". ";
                throw new BrowserActionError(
                  `Invalid selector ${JSON.stringify(opts.selector)}: ${detail}${separator}` +
                    "Fix the selector syntax or take a fresh snapshot to pick another selector.",
                );
              }
              throw error;
            }
            phase = "document-check";
            assertCurrent();
            return text;
          },
        }),
    );
  };
  const text = await withTimeout(awaitActionWithAbort(read(), signal), timeout, {
    createError: () => {
      const error = deadlineError();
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
