import { createHash } from "node:crypto";
import { sleepWithAbort } from "openclaw/plugin-sdk/retry-runtime";
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import type { CdpProtocolSend } from "./cdp-ax.js";
import { assertCdpEndpointAllowed, type CdpSendFn, withCdpSocket } from "./cdp.helpers.js";

/** HTTP and WebSocket timeout options for CDP actions that need discovery. */
export type CdpActionTimeouts = {
  httpTimeoutMs?: number;
  handshakeTimeoutMs?: number;
};

const CDP_TARGET_NAVIGATION_RESULT_TIMEOUT_MS = 2_000;
const CDP_TARGET_NAVIGATION_RESULT_POLL_MS = 50;
const CDP_TARGET_NAVIGATION_STABILITY_MS = 250;

type CdpGetFrameTreeSend = (method: "Page.getFrameTree") => Promise<unknown>;

type CdpFrameTree = {
  frame?: {
    id?: unknown;
    loaderId?: unknown;
    unreachableUrl?: unknown;
    url?: unknown;
    urlFragment?: unknown;
  };
  childFrames?: CdpFrameTree[];
};

type CdpFrameTreeResult = {
  frameTree?: CdpFrameTree;
};

export type CdpDocumentIdentities = {
  mainFrame?: string;
  frameTree?: string;
  url?: string;
};

export type CurrentDocumentPolicy = {
  assertCurrentUrlAllowed?: (url: string, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
};

/** Browser-process state remains available while a renderer is blocked by a dialog. */
export async function readCdpCurrentHistoryUrl(
  send: (method: "Page.getNavigationHistory") => Promise<unknown>,
): Promise<string> {
  // SAFETY: CDP defines currentIndex and entries; the selected URL is validated below.
  const history = (await send("Page.getNavigationHistory")) as {
    currentIndex?: number;
    entries?: Array<{ url?: string }>;
  };
  const url = history.entries?.[history.currentIndex ?? -1]?.url;
  if (typeof url !== "string" || !url.trim()) {
    throw new Error("Could not identify the current browser document; retry.");
  }
  return url;
}

export async function assertCdpDocumentAllowed(
  identities: CdpDocumentIdentities,
  policy: CurrentDocumentPolicy,
): Promise<void> {
  policy.signal?.throwIfAborted();
  if (!policy.assertCurrentUrlAllowed) {
    return;
  }
  if (!identities.mainFrame || !identities.url) {
    throw new Error("Could not identify the current browser document; retry.");
  }
  await policy.assertCurrentUrlAllowed(identities.url, policy.signal);
  policy.signal?.throwIfAborted();
}

/** Quarantine document bytes until the producing committed loader is verified. */
export async function withCdpDocumentRead<T>(
  send: CdpGetFrameTreeSend,
  policy: CurrentDocumentPolicy,
  run: () => Promise<T>,
): Promise<T> {
  if (!policy.assertCurrentUrlAllowed) {
    return await run();
  }
  const initial = await readCdpDocumentIdentities(send);
  await assertCdpDocumentAllowed(initial, policy);
  const result = await run();
  policy.signal?.throwIfAborted();
  const final = await readCdpDocumentIdentities(send);
  if (final.mainFrame !== initial.mainFrame || final.url !== initial.url) {
    throw new Error("Page changed while it was being read; retry.");
  }
  return result;
}

function readCommittedFrameUrl(
  frame: NonNullable<CdpFrameTreeResult["frameTree"]>["frame"],
): string | undefined {
  const unreachableUrl =
    typeof frame?.unreachableUrl === "string" ? frame.unreachableUrl.trim() : "";
  if (unreachableUrl) {
    return unreachableUrl;
  }
  const url = typeof frame?.url === "string" ? frame.url.trim() : "";
  // Chrome reports ":" for the initial empty document before navigation commits.
  if (url === ":") {
    return undefined;
  }
  const fragment = typeof frame?.urlFragment === "string" ? frame.urlFragment.trim() : "";
  return url ? `${url}${fragment}` : undefined;
}

/** Read committed document identities together so snapshot facts share one browser observation. */
export async function readCdpDocumentIdentities(
  send: CdpGetFrameTreeSend,
): Promise<CdpDocumentIdentities> {
  const result = (await send("Page.getFrameTree").catch(() => null)) as CdpFrameTreeResult | null;
  const root = result?.frameTree;
  const loaderId = root?.frame?.loaderId;
  const identities: CdpDocumentIdentities = {
    url: readCommittedFrameUrl(root?.frame),
    mainFrame:
      typeof loaderId === "string" && loaderId.trim() ? `cdp:${loaderId.trim()}` : undefined,
  };
  const pending = root ? [root] : [];
  const documents: [string, string][] = [];
  while (pending.length) {
    const node = pending.pop()!;
    const id = node.frame?.id;
    const loader = node.frame?.loaderId;
    if (typeof id !== "string" || !id.trim() || typeof loader !== "string" || !loader.trim()) {
      return identities;
    }
    documents.push([id.trim(), loader.trim()]);
    for (const child of node.childFrames ?? []) {
      pending.push(child);
    }
  }
  if (documents.length) {
    documents.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    identities.frameTree = `cdp-tree:${createHash("sha256").update(JSON.stringify(documents)).digest("hex")}`;
  }
  return identities;
}

async function waitForCdpNavigationResult(
  send: CdpSendFn,
  sessionId: string | undefined,
  requestedUrl: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const deadline = performance.now() + CDP_TARGET_NAVIGATION_RESULT_TIMEOUT_MS;
  const requestedAboutBlank = requestedUrl.trim() === "" || requestedUrl.trim() === "about:blank";
  let stableCandidate: { key: string; since: number } | undefined;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const frameTree = await send("Page.getFrameTree", undefined, sessionId).catch(() => null);
    signal?.throwIfAborted();
    const frame = (frameTree as CdpFrameTreeResult | null)?.frameTree?.frame;
    const finalUrl = readCommittedFrameUrl(frame);
    if (requestedAboutBlank && finalUrl === "about:blank") {
      return finalUrl;
    }
    const loaderId = typeof frame?.loaderId === "string" ? frame.loaderId.trim() : "";
    // Page.getFrameTree is browser-owned: its main frame URL and loader id
    // describe the currently committed document, not a provisional request or
    // page-overridable JavaScript value. A short stable window catches immediate
    // client redirects without waiting for slow subresources to finish loading.
    if (finalUrl && finalUrl !== "about:blank" && loaderId) {
      const key = `${loaderId}\n${finalUrl}`;
      const now = performance.now();
      if (stableCandidate?.key === key) {
        if (now - stableCandidate.since >= CDP_TARGET_NAVIGATION_STABILITY_MS) {
          return finalUrl;
        }
      } else {
        stableCandidate = { key, since: now };
      }
    } else {
      stableCandidate = undefined;
    }
    await sleepWithAbort(CDP_TARGET_NAVIGATION_RESULT_POLL_MS);
  }
  return undefined;
}

/** Enable the page domains shared by target preparation and page operations. */
export async function prepareCdpPageSession(
  send: CdpProtocolSend,
  sessionId?: string,
): Promise<void> {
  await Promise.all([
    send("Page.enable", undefined, sessionId).catch(() => {}),
    send("Runtime.enable", undefined, sessionId).catch(() => {}),
    send("Network.enable", undefined, sessionId).catch(() => {}),
    send("DOM.enable", undefined, sessionId).catch(() => {}),
    send("Accessibility.enable", undefined, sessionId).catch(() => {}),
  ]);
  await send("Runtime.runIfWaitingForDebugger", undefined, sessionId).catch(() => {});
}

/** Prepare a created target and optionally observe its committed document URL. */
export async function prepareCdpTargetSession(
  send: CdpSendFn,
  targetId: string,
  navigationUrl?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const attached = (await send("Target.attachToTarget", {
    targetId,
    flatten: true,
  }).catch(() => null)) as { sessionId?: unknown } | null;
  const sessionId = typeof attached?.sessionId === "string" ? attached.sessionId : undefined;
  if (!sessionId) {
    return undefined;
  }
  try {
    await prepareCdpPageSession(send, sessionId);
    return navigationUrl === undefined
      ? undefined
      : await waitForCdpNavigationResult(send, sessionId, navigationUrl, signal);
  } finally {
    await send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

/** Read the committed document URL from a page-level CDP WebSocket. */
export async function waitForCdpCommittedNavigationUrl(opts: {
  wsUrl: string;
  configuredCdpUrl: string;
  cdpPolicy: SsrFPolicy;
  requestedUrl: string;
  signal?: AbortSignal;
  timeouts?: CdpActionTimeouts;
}): Promise<string | undefined> {
  const pinned = await assertCdpEndpointAllowed(opts.wsUrl, opts.cdpPolicy, {
    source: "discovered",
    configuredUrl: opts.configuredCdpUrl,
  });
  opts.signal?.throwIfAborted();
  try {
    return await withCdpSocket(
      opts.wsUrl,
      async (send) => {
        opts.signal?.throwIfAborted();
        await send("Page.enable");
        return await waitForCdpNavigationResult(send, undefined, opts.requestedUrl, opts.signal);
      },
      {
        commandTimeoutMs: opts.timeouts?.httpTimeoutMs ?? CDP_TARGET_NAVIGATION_RESULT_TIMEOUT_MS,
        handshakeTimeoutMs: opts.timeouts?.handshakeTimeoutMs,
        handshakeRetries: 0,
        lookup: pinned?.lookup,
      },
    );
  } catch {
    opts.signal?.throwIfAborted();
    return undefined;
  }
}
