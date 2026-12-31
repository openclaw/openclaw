import { randomUUID } from "node:crypto";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/client";
import { buildTimeoutAbortSignal, createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { racePromiseWithAbortSignal, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  appendCdpPath,
  fetchJson,
  fetchOk,
  normalizeCdpHttpBaseForJsonEndpoints,
  resolveCdpTabOwnership,
} from "./cdp.helpers.js";
import {
  navigateChromeMcpPageOnTarget,
  resolveChromeMcpNavigateCallTimeoutMs,
} from "./chrome-mcp-actions.js";
import {
  CHROME_MCP_NAVIGATE_TIMEOUT_MS,
  CHROME_MCP_NEW_PAGE_TIMEOUT_MS,
  ChromeMcpReconnectRequiredError,
  type ChromeMcpCallOptions,
  type ChromeMcpOpenOptions,
  type ChromeMcpProfileOptions,
} from "./chrome-mcp-contracts.js";
import { extractStructuredPages } from "./chrome-mcp-result.js";
import {
  ChromeMcpInspectionTimeout,
  ChromeMcpRequestTimeout,
  getChromeMcpRoutingState,
  registerChromeMcpTargets,
  withChromeMcpLease,
} from "./chrome-mcp-routing.js";
import type { BrowserOpenResult, BrowserTab, BrowserTabOwnership } from "./client.types.js";
import { BrowserCdpEndpointBlockedError } from "./errors.js";

export async function ensureChromeMcpAvailable(
  profileName: string,
  profileOptions?: ChromeMcpProfileOptions,
  options: ChromeMcpCallOptions = {},
): Promise<void> {
  await withChromeMcpLease(profileName, profileOptions, options, async () => {});
}

export async function listChromeMcpTabs(
  profileName: string,
  profileOptions?: ChromeMcpProfileOptions,
  options: ChromeMcpCallOptions = {},
): Promise<BrowserTab[]> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withChromeMcpLease(profileName, profileOptions, options, async (operation) =>
        (await operation.listTargets()).map(({ page, targetId }) => ({
          targetId,
          title: "",
          url: page.url ?? "",
          type: "page",
        })),
      );
    } catch (err) {
      if (err instanceof ChromeMcpReconnectRequiredError && attempt === 0) {
        continue;
      }
      throw err;
    }
  }
}

async function lookupChromeMcpMarkerNativeTarget(params: {
  browserUrl: string;
  markerUrl: string;
  options: ChromeMcpOpenOptions;
}): Promise<string | undefined> {
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(params.browserUrl);
  const rawTargets = await fetchJson<unknown>(
    appendCdpPath(cdpHttpBase, "/json/list"),
    params.options.cdpTimeouts?.httpTimeoutMs,
    { signal: params.options.signal },
    params.options.cdpPolicy,
  );
  if (!Array.isArray(rawTargets)) {
    throw new Error("CDP target list response was not an array");
  }
  if (rawTargets.some((target) => !target || typeof target !== "object")) {
    throw new Error("CDP target list response contained a malformed entry");
  }
  const targets = rawTargets as Array<{ id?: unknown; url?: unknown; type?: unknown }>;
  const matches = targets.filter(
    (target) =>
      target.url === params.markerUrl &&
      typeof target.id === "string" &&
      target.id.trim() &&
      (target.type === undefined || target.type === "page"),
  );
  if (matches.length !== 1) {
    return undefined;
  }
  const nativeTargetId = matches[0]?.id;
  return typeof nativeTargetId === "string" ? nativeTargetId.trim() || undefined : undefined;
}

async function captureChromeMcpTabOwnership(params: {
  profileName: string;
  browserUrl: string | undefined;
  markerUrl: string | undefined;
  options: ChromeMcpOpenOptions;
}): Promise<{ ownership: BrowserTabOwnership; nativeTargetId?: string }> {
  if (!params.browserUrl || !params.markerUrl) {
    return { ownership: { status: "non-durable", reason: "explicit-cdp-url-required" } };
  }
  let nativeTargetId: string | undefined;
  try {
    nativeTargetId = await lookupChromeMcpMarkerNativeTarget({
      browserUrl: params.browserUrl,
      markerUrl: params.markerUrl,
      options: params.options,
    });
  } catch (error) {
    if (params.options.signal?.aborted) {
      throw params.options.signal.reason ?? error;
    }
    if (error instanceof BrowserCdpEndpointBlockedError) {
      throw error;
    }
    return { ownership: { status: "non-durable", reason: "target-marker-lookup-failed" } };
  }
  if (!nativeTargetId) {
    return { ownership: { status: "non-durable", reason: "target-marker-not-unique" } };
  }
  const ownership = await resolveCdpTabOwnership({
    profileName: params.profileName,
    cdpUrl: params.browserUrl,
    nativeTargetId,
    timeoutMs: params.options.cdpTimeouts?.httpTimeoutMs,
    signal: params.options.signal,
    ssrfPolicy: params.options.cdpPolicy,
  });
  return { ownership, nativeTargetId };
}

function remainingOpenTabMs(deadline: number): number {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) {
    throw new Error("Chrome MCP tab open timed out.");
  }
  return remaining;
}

export async function openChromeMcpTab(
  profileName: string,
  url: string,
  profileOptions: ChromeMcpProfileOptions | undefined,
  options: ChromeMcpOpenOptions,
): Promise<BrowserOpenResult> {
  options.signal?.throwIfAborted();
  const deadline =
    options.timeoutMs === undefined
      ? options.deadline
      : Math.min(options.deadline ?? Infinity, performance.now() + options.timeoutMs);
  const budget = buildTimeoutAbortSignal({
    timeoutMs: deadline === undefined ? undefined : remainingOpenTabMs(deadline),
    signal: options.signal,
    logTimeout: false,
  });
  const requestTimeout = createDeferred<never>();
  const open = () =>
    openChromeMcpTabWithLease(profileName, url, profileOptions, {
      ...options,
      deadline,
      signal: budget.signal,
      reportFailure: (error) => {
        if (error instanceof ChromeMcpRequestTimeout) {
          requestTimeout.reject(error);
        }
      },
    });
  try {
    return await racePromiseWithAbortSignal(
      () => Promise.race([open(), requestTimeout.promise]),
      budget.signal,
      (signal) => signal.reason,
    );
  } finally {
    budget.cleanup();
  }
}

async function openChromeMcpTabWithLease(
  profileName: string,
  url: string,
  profileOptions: ChromeMcpProfileOptions | undefined,
  options: ChromeMcpOpenOptions & { reportFailure: (error: unknown) => void },
): Promise<BrowserOpenResult> {
  const targetUrl = url.trim() || "about:blank";
  const withinTabBudget = (phaseMs: number) =>
    options.deadline === undefined
      ? phaseMs
      : Math.min(phaseMs, remainingOpenTabMs(options.deadline));
  const assertOpenBudget = () => {
    options.signal?.throwIfAborted();
    if (options.deadline !== undefined) {
      remainingOpenTabMs(options.deadline);
    }
  };
  const leaseOptions = { ...options, allowPageCleanup: true as const };
  return await withChromeMcpLease(profileName, profileOptions, leaseOptions, async (operation) => {
    const { session, profileOptions: normalizedProfileOptions, requestCapMs } = operation;
    const newPageTimeoutMs = withinTabBudget(
      resolveTimeoutMs(
        "plugin.browser.mcp.new-page",
        options.timeoutMs ?? CHROME_MCP_NEW_PAGE_TIMEOUT_MS,
      ),
    );
    const existingPages = await operation
      .listTargets({
        timeoutMs: newPageTimeoutMs,
        signal: options.signal,
      })
      .catch((error: unknown) => {
        options.reportFailure(error);
        throw error;
      });
    const canUseMcpCompensation = existingPages.length > 0;
    if (!canUseMcpCompensation && !normalizedProfileOptions.browserUrl) {
      throw new Error(
        "Chrome MCP cannot safely open the first page without an explicit CDP endpoint.",
      );
    }
    const markerUrl =
      normalizedProfileOptions.browserUrl || options.deadline !== undefined || requestCapMs
        ? `about:blank#openclaw-${randomUUID()}`
        : undefined;
    const initialUrl = markerUrl ?? "about:blank";
    let capturedNativeTargetId: string | undefined;
    let created: ReturnType<typeof registerChromeMcpTargets>[number] | undefined;
    const closeUntrackedPage = async (openError: unknown) => {
      if (
        !created &&
        !normalizedProfileOptions.browserUrl &&
        markerUrl &&
        openError instanceof ChromeMcpInspectionTimeout
      ) {
        const targets = await operation.listTargets({ timeoutMs: newPageTimeoutMs });
        const matches = targets.filter(({ page }) => page.url === markerUrl);
        const candidate = matches.length === 1 ? matches[0] : undefined;
        if (candidate && !existingPages.some(({ page }) => page.id === candidate.page.id)) {
          created = candidate;
        }
      }
      let directCloseError: unknown;
      if (normalizedProfileOptions.browserUrl && markerUrl) {
        try {
          const nativeTargetId =
            capturedNativeTargetId ??
            (await lookupChromeMcpMarkerNativeTarget({
              browserUrl: normalizedProfileOptions.browserUrl,
              markerUrl,
              options: { ...options, signal: undefined },
            }));
          if (nativeTargetId) {
            const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(
              normalizedProfileOptions.browserUrl,
            );
            await fetchOk(
              appendCdpPath(cdpHttpBase, `/json/close/${encodeURIComponent(nativeTargetId)}`),
              options.cdpTimeouts?.httpTimeoutMs,
              undefined,
              options.cdpPolicy,
            );
            if (created) {
              const routing = getChromeMcpRoutingState(session);
              routing.targetIdByPageId.delete(created.page.id);
              routing.snapshotsByTarget.delete(created.targetId);
            }
            return;
          }
        } catch (error) {
          directCloseError = error;
        }
      }
      if (!created && directCloseError === undefined) {
        return;
      }
      if (!created || !canUseMcpCompensation) {
        throw directCloseError instanceof Error
          ? directCloseError
          : new Error("Could not resolve the created Chrome MCP target", {
              cause: directCloseError,
            });
      }
      await operation.callTool(
        "close_page",
        { pageId: created.page.id },
        { timeoutMs: newPageTimeoutMs },
      );
      const routing = getChromeMcpRoutingState(session);
      routing.targetIdByPageId.delete(created.page.id);
      routing.snapshotsByTarget.delete(created.targetId);
    };
    options.signal?.throwIfAborted();
    const createCallTimeoutMs = withinTabBudget(
      requestCapMs ??
        Math.max(
          DEFAULT_REQUEST_TIMEOUT_MSEC,
          resolveChromeMcpNavigateCallTimeoutMs(newPageTimeoutMs),
        ),
    );
    try {
      const result = await operation.callTool(
        "new_page",
        {
          url: initialUrl,
          timeout: Math.min(newPageTimeoutMs, createCallTimeoutMs),
        },
        {
          preserveSessionOnTimeout:
            !normalizedProfileOptions.browserUrl && markerUrl ? true : undefined,
          timeoutMs: createCallTimeoutMs,
        },
      );
      const createdPages = registerChromeMcpTargets(session, extractStructuredPages(result), {
        authoritative: false,
      });
      const candidate = createdPages.find(({ page }) => page.selected) ?? createdPages.at(-1);
      if (!candidate || existingPages.some(({ page }) => page.id === candidate.page.id)) {
        throw new Error("Chrome MCP did not return the created page.");
      }
      created = candidate;
      assertOpenBudget();
      const captured = await captureChromeMcpTabOwnership({
        profileName,
        browserUrl: normalizedProfileOptions.browserUrl,
        markerUrl,
        options,
      });
      capturedNativeTargetId = captured.nativeTargetId;
      if (!canUseMcpCompensation && captured.ownership.status !== "durable") {
        throw new Error(
          "Chrome MCP cannot safely track the first page without durable CDP ownership.",
        );
      }
      let page = created.page;
      if (targetUrl !== initialUrl) {
        page = await navigateChromeMcpPageOnTarget(
          {
            targetId: created.targetId,
            url: targetUrl,
            timeoutMs: withinTabBudget(
              resolveTimeoutMs(
                "plugin.browser.mcp.navigation",
                options.timeoutMs ?? CHROME_MCP_NAVIGATE_TIMEOUT_MS,
              ),
            ),
            signal: options.signal,
          },
          { ...operation, pageId: created.page.id },
          "Chrome MCP created page identity changed before navigation completed.",
        );
      }
      const resolvedUrl = page.url ?? targetUrl;
      if (options.assertResultUrlAllowed) {
        assertOpenBudget();
        await options.assertResultUrlAllowed(resolvedUrl, options.signal);
      }
      assertOpenBudget();
      return {
        targetId: created.targetId,
        title: "",
        url: resolvedUrl,
        type: "page",
        ownership: captured.ownership,
      };
    } catch (openError) {
      options.reportFailure(openError);
      try {
        await closeUntrackedPage(openError);
      } catch (closeError) {
        throw Object.assign(
          new Error("Failed to open a tracked Chrome MCP page and close its marker", {
            cause: openError,
          }),
          { errors: [openError, closeError] },
        );
      }
      throw openError;
    }
  });
}
