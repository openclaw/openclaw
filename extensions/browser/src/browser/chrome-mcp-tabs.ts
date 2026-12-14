import { randomUUID } from "node:crypto";
import {
  appendCdpPath,
  fetchJson,
  fetchOk,
  normalizeCdpHttpBaseForJsonEndpoints,
  resolveCdpTabOwnership,
  resolveCdpTabOwnershipContext,
  withCdpSocket,
} from "./cdp.helpers.js";
import { navigateChromeMcpPageOnTarget } from "./chrome-mcp-actions.js";
import {
  CHROME_MCP_NAVIGATE_TIMEOUT_MS,
  CHROME_MCP_NEW_PAGE_TIMEOUT_MS,
  ChromeMcpReconnectRequiredError,
  type ChromeMcpCallOptions,
  type ChromeMcpOpenOptions,
  type ChromeMcpProfileOptions,
} from "./chrome-mcp-contracts.js";
import { normalizeChromeMcpOptions } from "./chrome-mcp-options.js";
import { extractJsonMessage, extractStructuredPages } from "./chrome-mcp-result.js";
import {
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

export async function openChromeMcpTab(
  profileName: string,
  url: string,
  profileOptions: ChromeMcpProfileOptions | undefined,
  options: ChromeMcpOpenOptions,
): Promise<BrowserOpenResult> {
  const targetUrl = url.trim() || "about:blank";
  return await withChromeMcpLease(profileName, profileOptions, options, async (operation) => {
    const { session, profileOptions: normalizedProfileOptions } = operation;
    const existingPages = await operation.listTargets({
      timeoutMs: CHROME_MCP_NEW_PAGE_TIMEOUT_MS,
      signal: options.signal,
    });
    const canUseMcpCompensation = existingPages.length > 0;
    if (!canUseMcpCompensation && !normalizedProfileOptions.browserUrl) {
      throw new Error(
        "Chrome MCP cannot safely open the first page without an explicit CDP endpoint.",
      );
    }
    const markerUrl = normalizedProfileOptions.browserUrl
      ? `about:blank#openclaw-${randomUUID()}`
      : undefined;
    const initialUrl = markerUrl ?? "about:blank";
    const result = await operation.callTool("new_page", {
      url: initialUrl,
      timeout: CHROME_MCP_NEW_PAGE_TIMEOUT_MS,
    });
    const createdPages = registerChromeMcpTargets(session, extractStructuredPages(result), {
      authoritative: false,
    });
    const created = createdPages.find(({ page }) => page.selected) ?? createdPages.at(-1);
    if (!created) {
      throw new Error("Chrome MCP did not return the created page.");
    }
    let capturedNativeTargetId: string | undefined;
    const closeUntrackedPage = async () => {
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
            const routing = getChromeMcpRoutingState(session);
            routing.targetIdByPageId.delete(created.page.id);
            routing.snapshotsByTarget.delete(created.targetId);
            return;
          }
        } catch (error) {
          directCloseError = error;
        }
      }
      if (!canUseMcpCompensation) {
        throw directCloseError instanceof Error
          ? directCloseError
          : new Error("Could not resolve the created Chrome MCP target", {
              cause: directCloseError,
            });
      }
      await operation.callTool(
        "close_page",
        { pageId: created.page.id },
        { timeoutMs: CHROME_MCP_NEW_PAGE_TIMEOUT_MS },
      );
      const routing = getChromeMcpRoutingState(session);
      routing.targetIdByPageId.delete(created.page.id);
      routing.snapshotsByTarget.delete(created.targetId);
    };
    try {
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
            timeoutMs: CHROME_MCP_NAVIGATE_TIMEOUT_MS,
            signal: options.signal,
          },
          { ...operation, pageId: created.page.id },
          "Chrome MCP created page identity changed before navigation completed.",
        );
      }
      return {
        targetId: created.targetId,
        title: "",
        url: page.url ?? targetUrl,
        type: "page",
        ownership: captured.ownership,
      };
    } catch (openError) {
      try {
        await closeUntrackedPage();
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

export async function resolveChromeMcpDurableTargetHandles(params: {
  profileName: string;
  profileOptions?: ChromeMcpProfileOptions;
  tabs: readonly BrowserTab[];
  durableRecords: readonly {
    nativeTargetId: string;
    profileFingerprint: string;
    browserInstanceFingerprint: string;
  }[];
  options?: ChromeMcpOpenOptions;
}): Promise<{ resolved: boolean; handlesByNativeTargetId: Map<string, string> }> {
  const handlesByNativeTargetId = new Map<string, string>();
  if (params.durableRecords.length === 0 || params.tabs.length === 0) {
    return { resolved: true, handlesByNativeTargetId };
  }
  const normalized = normalizeChromeMcpOptions(params.profileOptions);
  if (!normalized.browserUrl) {
    return { resolved: false, handlesByNativeTargetId };
  }
  const resolvedContext = await resolveCdpTabOwnershipContext({
    profileName: params.profileName,
    cdpUrl: normalized.browserUrl,
    nativeTargetId: "probe",
    timeoutMs: params.options?.timeoutMs,
    signal: params.options?.signal,
    ssrfPolicy: params.options?.cdpPolicy ?? {},
  });
  if (resolvedContext.ownership.status !== "durable" || !resolvedContext.browserWebSocketUrl) {
    return { resolved: false, handlesByNativeTargetId };
  }
  const expectedProfileFp = resolvedContext.ownership.profileFingerprint;
  const expectedBrowserFp = resolvedContext.ownership.browserInstanceFingerprint;
  const matchingNativeIds = new Set<string>();
  for (const record of params.durableRecords) {
    if (
      record.profileFingerprint === expectedProfileFp &&
      record.browserInstanceFingerprint === expectedBrowserFp
    ) {
      matchingNativeIds.add(record.nativeTargetId);
    }
  }
  if (matchingNativeIds.size === 0) {
    return { resolved: true, handlesByNativeTargetId };
  }
  try {
    return await withCdpSocket(
      resolvedContext.browserWebSocketUrl,
      async (send) => {
        params.options?.signal?.throwIfAborted();
        const response = await send("Target.getTargets");
        params.options?.signal?.throwIfAborted();
        const targetInfos =
          response && typeof response === "object"
            ? (response as { targetInfos?: unknown }).targetInfos
            : undefined;
        if (!Array.isArray(targetInfos)) {
          return { resolved: false, handlesByNativeTargetId };
        }
        const liveNativeIds: string[] = [];
        for (const info of targetInfos) {
          if (!info || typeof info !== "object") {
            continue;
          }
          const rec = info as { targetId?: unknown; type?: unknown };
          if (
            typeof rec.targetId === "string" &&
            (rec.type === undefined || rec.type === "page") &&
            matchingNativeIds.has(rec.targetId)
          ) {
            liveNativeIds.push(rec.targetId);
          }
        }
        if (liveNativeIds.length === 0) {
          return { resolved: true, handlesByNativeTargetId };
        }
        const probes: Array<{
          nativeTargetId: string;
          sessionId: string;
          probeKey: string;
          token: string;
        }> = [];
        let allAttached = true;
        try {
          for (const nativeTargetId of liveNativeIds) {
            try {
              const attached = (await send("Target.attachToTarget", {
                targetId: nativeTargetId,
                flatten: true,
              })) as { sessionId?: unknown } | undefined;
              const sessionId =
                typeof attached?.sessionId === "string" ? attached.sessionId : undefined;
              if (!sessionId) {
                allAttached = false;
                continue;
              }
              const probeKey = `__openclawMcpOwner_${randomUUID().replaceAll("-", "")}`;
              const token = randomUUID();
              await send(
                "Runtime.evaluate",
                {
                  expression: `Object.defineProperty(globalThis, ${JSON.stringify(probeKey)}, { value: ${JSON.stringify(token)}, configurable: true }); true;`,
                  returnByValue: true,
                },
                sessionId,
              );
              probes.push({ nativeTargetId, sessionId, probeKey, token });
            } catch (error) {
              if (params.options?.signal?.aborted) {
                throw params.options.signal.reason ?? error;
              }
              allAttached = false;
            }
          }
          if (probes.length === 0) {
            return { resolved: false, handlesByNativeTargetId };
          }
          const probeByKey = new Map(probes.map((entry) => [entry.probeKey, entry]));
          const probeKeys = probes.map((entry) => entry.probeKey);
          const probeFn = `() => { const keys = ${JSON.stringify(probeKeys)}; const hits = {}; for (const k of keys) { const v = globalThis[k]; if (typeof v === "string") { hits[k] = v; } } return hits; }`;
          let allMatched = allAttached;
          await withChromeMcpLease(
            params.profileName,
            params.profileOptions,
            params.options ?? {},
            async (operation) => {
              const routing = getChromeMcpRoutingState(operation.session);
              for (const tab of params.tabs) {
                const pageId = [...routing.targetIdByPageId].find(
                  ([, targetId]) => targetId === tab.targetId,
                )?.[0];
                if (pageId === undefined) {
                  continue;
                }
                try {
                  const evaluated = extractJsonMessage(
                    await operation.callTool("evaluate_script", {
                      pageId,
                      function: probeFn,
                      waitForStableDom: false,
                    }),
                  );
                  if (!evaluated || typeof evaluated !== "object") {
                    continue;
                  }
                  for (const [key, value] of Object.entries(evaluated as Record<string, unknown>)) {
                    const probe = probeByKey.get(key);
                    if (!probe || value !== probe.token) {
                      continue;
                    }
                    const existing = handlesByNativeTargetId.get(probe.nativeTargetId);
                    if (existing && existing !== tab.targetId) {
                      allMatched = false;
                    } else {
                      handlesByNativeTargetId.set(probe.nativeTargetId, tab.targetId);
                    }
                  }
                } catch (error) {
                  if (params.options?.signal?.aborted) {
                    throw params.options.signal.reason ?? error;
                  }
                  allMatched = false;
                }
              }
            },
          );
          if (handlesByNativeTargetId.size !== liveNativeIds.length) {
            allMatched = false;
          }
          return { resolved: allMatched, handlesByNativeTargetId };
        } finally {
          if (!params.options?.signal?.aborted) {
            for (const probe of probes) {
              if (params.options?.signal?.aborted) {
                break;
              }
              await send(
                "Runtime.evaluate",
                {
                  expression: `delete globalThis[${JSON.stringify(probe.probeKey)}]; true;`,
                  returnByValue: true,
                },
                probe.sessionId,
              ).catch(() => {});
              if (params.options?.signal?.aborted) {
                break;
              }
              await send("Target.detachFromTarget", { sessionId: probe.sessionId }).catch(() => {});
            }
          }
        }
      },
      {
        lookup: resolvedContext.browserWebSocketLookup,
        signal: params.options?.signal,
        handshakeTimeoutMs: params.options?.timeoutMs ?? 5_000,
        commandTimeoutMs: params.options?.timeoutMs ?? 5_000,
        abortScope: "operation",
      },
    );
  } catch (error) {
    if (params.options?.signal?.aborted) {
      throw params.options.signal.reason ?? error;
    }
    return { resolved: false, handlesByNativeTargetId };
  }
}
