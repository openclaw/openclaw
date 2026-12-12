import type { lookup as dnsLookupCb } from "node:dns";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { axValue, type AriaSnapshotNode, type RawAXNode } from "./cdp-ax.js";
import {
  prepareCdpPageSession,
  prepareCdpTargetSession,
  readCdpDocumentIdentities,
  readCdpCurrentHistoryUrl,
  withCdpDocumentRead,
  type CdpActionTimeouts,
  type CdpDocumentIdentities,
  type CurrentDocumentPolicy,
} from "./cdp-page-session.js";
import { PLAYWRIGHT_TARGET_INFO_TIMEOUT_MS } from "./cdp-timeouts.js";
import { CdpSocketError } from "./cdp-websocket.js";
import {
  appendCdpPath,
  assertCdpEndpointAllowed,
  type CdpSendFn,
  fetchJson,
  isWebSocketUrl,
  resolveCdpWebSocketDiscovery,
  scopeCdpPolicyToConfiguredEndpoint,
  withCdpSocket,
} from "./cdp.helpers.js";
import { assertBrowserNavigationAllowed, withBrowserNavigationPolicy } from "./navigation-guard.js";
import {
  readScreenshotViewport,
  SCREENSHOT_VIEWPORT_EXPRESSION,
  type ScreenshotCapture,
} from "./screenshot.js";
import { redactSensitiveAXNodeValues } from "./sensitive-field-values.js";

export { appendCdpPath, normalizeCdpWsUrl } from "./cdp.helpers.js";
export type { AriaSnapshotNode, RawAXNode } from "./cdp-ax.js";
export { snapshotRoleViaCdp } from "./cdp-role-snapshot.js";
export { type CdpActionTimeouts, waitForCdpCommittedNavigationUrl } from "./cdp-page-session.js";

/** Read committed document identities from a page-level CDP target. */
export async function getDocumentIdentitiesViaCdp(opts: {
  wsUrl: string;
  lookup?: typeof dnsLookupCb;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CdpDocumentIdentities> {
  return await withCdpSocket(opts.wsUrl, async (send) => await readCdpDocumentIdentities(send), {
    commandTimeoutMs: opts.timeoutMs ?? 5000,
    signal: opts.signal,
    abortScope: "operation",
    ...(opts.lookup ? { lookup: opts.lookup } : {}),
  });
}

export async function getCurrentHistoryUrlViaCdp(opts: {
  wsUrl: string;
  lookup?: typeof dnsLookupCb;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<string> {
  return await withCdpSocket(opts.wsUrl, readCdpCurrentHistoryUrl, {
    commandTimeoutMs: opts.timeoutMs,
    lookup: opts.lookup,
    signal: opts.signal,
    abortScope: "operation",
  });
}

/** Chrome emits Inspector.targetCrashed before acknowledging Inspector.enable on a dead page. */
export async function readCdpTargetCrashState(opts: {
  wsUrl: string;
  lookup?: typeof dnsLookupCb;
  signal?: AbortSignal;
}): Promise<boolean | undefined> {
  let crashed = false;
  try {
    await withCdpSocket(opts.wsUrl, (send) => send("Inspector.enable"), {
      lookup: opts.lookup,
      signal: opts.signal,
      abortScope: "operation",
      handshakeRetries: 0,
      handshakeTimeoutMs: PLAYWRIGHT_TARGET_INFO_TIMEOUT_MS,
      commandTimeoutMs: PLAYWRIGHT_TARGET_INFO_TIMEOUT_MS,
      onEvent(method) {
        if (method === "Inspector.targetCrashed") {
          crashed = true;
        }
      },
    });
    return crashed;
  } catch {
    opts.signal?.throwIfAborted();
    // A failed connection says nothing about the renderer. Let the requested action proceed.
    return undefined;
  }
}

export async function captureScreenshot(
  opts: CurrentDocumentPolicy & {
    wsUrl: string;
    lookup?: typeof dnsLookupCb;
    fullPage?: boolean;
    format?: "png" | "jpeg";
    quality?: number; // jpeg only (0..100)
    timeoutMs?: number;
    /** Effective launch mode recorded on the owned Chrome process, when known. */
    headless?: boolean;
  },
): Promise<ScreenshotCapture> {
  return await withCdpSocket(
    opts.wsUrl,
    async (send) =>
      await withCdpDocumentRead(send, opts, async () => {
        await send("Page.enable");

        // Headless background tabs need activation to produce a frame. Preserve
        // focus only when the browser process is authoritatively known headed.
        if (opts.headless !== false) {
          await send("Page.bringToFront").catch(() => {});
        }

        const format = opts.format ?? "png";
        const quality =
          format === "jpeg"
            ? Math.max(0, Math.min(100, Math.round(opts.quality ?? 85)))
            : undefined;

        const viewport = opts.fullPage
          ? undefined
          : readScreenshotViewport(
              (
                (await send("Runtime.evaluate", {
                  expression: SCREENSHOT_VIEWPORT_EXPRESSION,
                  returnByValue: true,
                  // SAFETY: Runtime.evaluate returns a RemoteObject; its by-value payload stays unknown until validated.
                })) as { result?: { value?: unknown } }
              ).result?.value,
            );
        // This path has no Playwright viewport owner. Chromium captures the whole
        // document without changing its layout; emulated pages use their owner session.
        const result = (await send("Page.captureScreenshot", {
          format,
          ...(quality !== undefined ? { quality } : {}),
          ...(opts.fullPage ? { captureBeyondViewport: true } : {}),
        })) as { data?: string };

        const base64 = result?.data;
        if (!base64) {
          throw new Error("Screenshot failed: missing data");
        }
        return { buffer: Buffer.from(base64, "base64"), ...(viewport && { viewport }) };
      }),
    {
      commandTimeoutMs: opts.timeoutMs,
      lookup: opts.lookup,
      signal: opts.signal,
      abortScope: "operation",
    },
  );
}

type BrowserCdpOptions = {
  cdpUrl: string;
  cdpPolicy: SsrFPolicy;
  timeouts?: CdpActionTimeouts;
  signal?: AbortSignal;
};

async function withBrowserCdpSocket<T>(
  opts: BrowserCdpOptions,
  run: (send: CdpSendFn) => Promise<T>,
): Promise<T> {
  const configuredCdpPin = await assertCdpEndpointAllowed(opts.cdpUrl, opts.cdpPolicy);
  const cdpControlPolicy = scopeCdpPolicyToConfiguredEndpoint(opts.cdpUrl, opts.cdpPolicy);

  const endpoint = await resolveCdpWebSocketDiscovery(opts.cdpUrl, async (discoveryUrl) => {
    let version: { webSocketDebuggerUrl?: string } | null = null;
    try {
      version = await fetchJson<{ webSocketDebuggerUrl?: string }>(
        appendCdpPath(discoveryUrl, "/json/version"),
        opts.timeouts?.httpTimeoutMs,
        { signal: opts.signal },
        cdpControlPolicy,
      );
    } catch (err) {
      if (!isWebSocketUrl(opts.cdpUrl)) {
        throw err;
      }
    }
    return version?.webSocketDebuggerUrl?.trim();
  });
  if (!endpoint) {
    throw new Error("CDP /json/version missing webSocketDebuggerUrl");
  }
  const wsUrl = endpoint.url;

  const candidateWsUrls =
    isWebSocketUrl(opts.cdpUrl) && wsUrl !== opts.cdpUrl ? [wsUrl, opts.cdpUrl] : [wsUrl];
  let lastError: unknown;
  for (const candidateWsUrl of candidateWsUrls) {
    try {
      const candidateCdpPin =
        candidateWsUrl === opts.cdpUrl
          ? configuredCdpPin
          : await assertCdpEndpointAllowed(candidateWsUrl, cdpControlPolicy, {
              source: "discovered",
              configuredUrl: opts.cdpUrl,
            });
      opts.signal?.throwIfAborted();
      return await withCdpSocket(candidateWsUrl, run, {
        commandTimeoutMs: opts.timeouts?.httpTimeoutMs ?? 5000,
        handshakeTimeoutMs: opts.timeouts?.handshakeTimeoutMs,
        lookup: candidateCdpPin?.lookup,
      });
    } catch (err) {
      opts.signal?.throwIfAborted();
      lastError = err;
    }
  }
  if (lastError instanceof Error) {
    throw lastError;
  }
  throw new Error("CDP browser request failed");
}

export async function isCdpTargetGone(
  opts: BrowserCdpOptions & { targetId: string },
): Promise<boolean> {
  try {
    return await withBrowserCdpSocket(opts, async (send) => {
      try {
        await send("Target.getTargetInfo", { targetId: opts.targetId });
        return false;
      } catch (error) {
        return (
          error instanceof CdpSocketError &&
          error.kind === "protocol" &&
          error.message === "No target with given id found"
        );
      }
    });
  } catch {
    opts.signal?.throwIfAborted();
    return false;
  }
}

/** Create a new browser target after applying navigation and CDP SSRF policy. */
export async function createTargetViaCdp(
  opts: BrowserCdpOptions & {
    url: string;
    /** The page navigation policy for `url`. */
    ssrfPolicy?: SsrFPolicy;
    /** Wait for the created document to finish navigation and return its authoritative URL. */
    waitForNavigationResult?: boolean;
    allowOperatorPages?: true;
  },
): Promise<{ targetId: string; finalUrl?: string }> {
  opts.signal?.throwIfAborted();
  await assertBrowserNavigationAllowed({
    url: opts.url,
    ...withBrowserNavigationPolicy(opts.ssrfPolicy, {
      allowOperatorPages: opts.allowOperatorPages,
    }),
  });
  return await withBrowserCdpSocket(opts, async (send) => {
    opts.signal?.throwIfAborted();
    const params = { url: opts.url, background: true }; // Target-id selection must not activate browser UI.
    const created = (await send("Target.createTarget", params)) as { targetId?: string };
    const targetId = created?.targetId?.trim() ?? "";
    if (!targetId) {
      throw new Error("CDP Target.createTarget returned no targetId");
    }
    try {
      opts.signal?.throwIfAborted();
      const finalUrl = await prepareCdpTargetSession(
        send,
        targetId,
        opts.waitForNavigationResult ? opts.url : undefined,
        opts.signal,
      );
      opts.signal?.throwIfAborted();
      return finalUrl ? { targetId, finalUrl } : { targetId };
    } catch (error) {
      // The caller cannot compensate until it receives this id. Keep cleanup
      // on the creating socket, independent of cancellation, before releasing it.
      await send("Target.closeTarget", { targetId }).catch(() => {});
      throw error;
    }
  });
}

const AX_REF_PREFIX = "ax";
export const AX_REF_PATTERN = new RegExp(`^${AX_REF_PREFIX}\\d+$`);

export function formatAriaSnapshot(nodes: RawAXNode[], limit: number): AriaSnapshotNode[] {
  const byId = new Map<string, RawAXNode>();
  for (const n of nodes) {
    if (n.nodeId) {
      byId.set(n.nodeId, n);
    }
  }

  // Heuristic: pick a root-ish node (one that is not referenced as a child), else first.
  const referenced = new Set<string>();
  for (const n of nodes) {
    for (const c of n.childIds ?? []) {
      referenced.add(c);
    }
  }
  const root = nodes.find((n) => n.nodeId && !referenced.has(n.nodeId)) ?? nodes[0];
  if (!root?.nodeId) {
    return [];
  }

  const out: AriaSnapshotNode[] = [];
  const stack: Array<{ node: RawAXNode; depth: number }> = [
    { node: byId.get(root.nodeId)!, depth: 0 },
  ];
  while (stack.length && out.length < limit) {
    const { node: n, depth } = stack.pop()!;
    const role = axValue(n.role);
    const name = axValue(n.name);
    const value = axValue(n.value);
    const description = axValue(n.description);
    const ref = `${AX_REF_PREFIX}${out.length + 1}`;
    out.push({
      ref,
      role: role || "unknown",
      name: name || "",
      ...(value ? { value } : {}),
      ...(description ? { description } : {}),
      ...(typeof n.backendDOMNodeId === "number" ? { backendDOMNodeId: n.backendDOMNodeId } : {}),
      depth,
    });

    const children = n.childIds ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const childId = children[i];
      const child = childId ? byId.get(childId) : undefined;
      if (child) {
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }

  return out;
}

export async function snapshotAria(opts: {
  wsUrl: string;
  lookup?: typeof dnsLookupCb;
  limit?: number;
  timeoutMs?: number;
}): Promise<{ nodes: AriaSnapshotNode[] }> {
  const limit = resolveIntegerOption(opts.limit, 500, { min: 1, max: 2000 });
  return await withCdpSocket(
    opts.wsUrl,
    async (send) => {
      await prepareCdpPageSession(send);
      const res = (await send("Accessibility.getFullAXTree")) as {
        nodes?: RawAXNode[];
      };
      const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
      await redactSensitiveAXNodeValues(send, nodes);
      return { nodes: formatAriaSnapshot(nodes, limit) };
    },
    { commandTimeoutMs: opts.timeoutMs ?? 5000, lookup: opts.lookup },
  );
}
