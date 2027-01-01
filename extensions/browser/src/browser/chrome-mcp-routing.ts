import { randomUUID } from "node:crypto";
import { SdkError } from "@modelcontextprotocol/client";
import { createPermitPool } from "openclaw/plugin-sdk/concurrency-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  CHROME_ATTACH_UNAVAILABLE_RE,
  CHROME_MCP_SESSION_TARGET_PREFIX,
  CHROME_MCP_SNAPSHOT_REF_PREFIX,
  MCP_REQUEST_TIMEOUT_CODE,
  STALE_SELECTED_PAGE_ERROR,
  ChromeMcpReconnectRequiredError,
  ChromeMcpDocumentUnavailableError,
  type ChromeMcpCallOptions,
  type ChromeMcpOptionsInput,
  type ChromeMcpRoutingState,
  type ChromeMcpSession,
  type ChromeMcpSessionLease,
  type ChromeMcpStructuredPage,
  type ChromeMcpTargetOperation,
  type ChromeMcpToolResult,
  type NormalizedChromeMcpProfileOptions,
} from "./chrome-mcp-contracts.js";
import { redactChromeMcpProfileLabelForDiagnostic } from "./chrome-mcp-diagnostics.js";
import { normalizeChromeMcpOptions } from "./chrome-mcp-options.js";
import {
  extractChromeMcpToolError,
  extractJsonMessage,
  extractSnapshot,
  extractStructuredPages,
  formatChromeMcpToolErrorMessage,
} from "./chrome-mcp-result.js";
import { getChromeMcpSessionOwner } from "./chrome-mcp-session.js";
import type { ChromeMcpSnapshotNode } from "./chrome-mcp.snapshot.js";
import {
  BrowserAttachUnavailableError,
  BrowserProfileUnavailableError,
  BrowserTabNotFoundError,
} from "./errors.js";

export function getChromeMcpRoutingState(session: ChromeMcpSession): ChromeMcpRoutingState {
  session.routing ??= {
    sessionNonce: randomUUID().replaceAll("-", "").slice(0, 12),
    operationPermits: createPermitPool(1),
    targetIdByPageId: new Map(),
    nextTargetHandleId: 1,
    snapshotsByTarget: new Map(),
    nextSnapshotRefId: 1,
  };
  return session.routing;
}

function validateChromeMcpSnapshotRefs(root: ChromeMcpSnapshotNode) {
  const documents = new Map<
    string,
    { document: ChromeMcpSnapshotNode; documentUid?: string; nodes: ChromeMcpSnapshotNode[] }
  >();
  const pending = [{ node: root, document: root, documentUid: normalizeOptionalString(root.id) }];
  for (let current = pending.pop(); current; current = pending.pop()) {
    const role = current.node.role?.trim().toLowerCase();
    const document = role === "rootwebarea" ? current.node : current.document;
    const uid = normalizeOptionalString(current.node.id);
    const documentUid = role === "rootwebarea" ? uid : current.documentUid;
    if (uid) {
      const previous = documents.get(uid);
      if (previous && previous.document !== document) {
        throw new Error(
          "Chrome MCP returned ambiguous element IDs across documents. " +
            "The snapshot and its refs were discarded. " +
            "Use a managed browser profile for this page; ref-free screenshots remain available.",
        );
      }
      if (previous) {
        previous.nodes.push(current.node);
      } else {
        documents.set(uid, { document, documentUid, nodes: [current.node] });
      }
    }
    for (const child of current.node.children?.toReversed() ?? []) {
      pending.push({
        node: child,
        document: role === "iframe" ? current.node : document,
        documentUid: role === "iframe" ? undefined : documentUid,
      });
    }
  }
  return documents;
}

export function registerChromeMcpSnapshot(
  session: ChromeMcpSession,
  targetId: string,
  result: ChromeMcpToolResult,
): { root: ChromeMcpSnapshotNode; documentUid: string } {
  const root = extractSnapshot(result);
  const documentUid = normalizeOptionalString(root.id);
  if (!documentUid || root.role?.trim().toLowerCase() !== "rootwebarea") {
    throw new Error("Chrome MCP snapshot did not contain a top-level document uid");
  }
  const documents = validateChromeMcpSnapshotRefs(root);
  const routing = getChromeMcpRoutingState(session);
  const refs = new Map<string, { uid: string; documentUid?: string }>();

  for (const [uid, binding] of documents) {
    const id = `${CHROME_MCP_SNAPSHOT_REF_PREFIX}${routing.sessionNonce}:${routing.nextSnapshotRefId}`;
    routing.nextSnapshotRefId += 1;
    refs.set(id, { uid, documentUid: binding.documentUid });
    for (const node of binding.nodes) {
      node.id = id;
    }
  }
  routing.snapshotsByTarget.set(targetId, { documentUid, refs });
  return { root, documentUid };
}

export function resolveChromeMcpSnapshotRef(
  session: ChromeMcpSession,
  targetId: string,
  refId: string,
) {
  const resolved = getChromeMcpRoutingState(session)
    .snapshotsByTarget.get(targetId)
    ?.refs.get(refId);
  if (!resolved) {
    throw new Error(`Unknown ref "${refId}". Run a new snapshot and use a ref from that snapshot.`);
  }
  return resolved;
}

type RoutedCallOptions = ChromeMcpCallOptions & { preserveSessionOnTimeout?: true };

export class ChromeMcpRequestTimeout extends Error {}

export class ChromeMcpInspectionTimeout extends ChromeMcpRequestTimeout {}

async function resetFailedSession(lease: ChromeMcpSessionLease) {
  if (!lease.temporary && lease.owner.isCurrent(lease.session)) {
    await lease.owner.close(lease.session);
  }
}

async function callTool(
  profileName: string,
  profileOptions: NormalizedChromeMcpProfileOptions,
  name: string,
  args: Record<string, unknown>,
  options: RoutedCallOptions,
  lease: {
    session: ChromeMcpSession;
    requestCapMs?: number;
    requestReset: () => Promise<void>;
  },
): Promise<ChromeMcpToolResult> {
  const { timeoutMs: phaseMs, signal } = options;
  const timeoutMs =
    phaseMs !== undefined && phaseMs > 0
      ? Math.min(phaseMs, lease.requestCapMs ?? phaseMs)
      : lease.requestCapMs;
  if (signal?.aborted) {
    throw signal.reason ?? new Error("aborted");
  }
  const request = { name, arguments: args };
  const toolDefinition = lease.session.tools?.find((tool) => tool.name === name);
  const rawCall = lease.session.client.callTool(request, {
    ...(timeoutMs !== undefined && timeoutMs > 0 ? { timeout: timeoutMs } : {}),
    ...(signal ? { signal } : {}),
    ...(toolDefinition ? { toolDefinition } : {}),
  });

  let result: ChromeMcpToolResult;
  try {
    result = await rawCall;
  } catch (err) {
    const timedOut = err instanceof SdkError && err.code === MCP_REQUEST_TIMEOUT_CODE;
    if (
      timedOut &&
      options.preserveSessionOnTimeout &&
      !signal?.aborted &&
      lease.session.transport.pid !== null
    ) {
      if (name === "new_page") {
        await lease.requestReset();
      }
      throw new ChromeMcpInspectionTimeout(
        name === "new_page"
          ? "Chrome MCP tab creation timed out."
          : "Browser document inspection timed out. Retry the request.",
        {
          cause: err,
        },
      );
    }
    await lease.requestReset();
    if (signal?.aborted) {
      throw toErrorObject(signal.reason ?? err, "Non-Error abort reason");
    }
    if (timedOut && timeoutMs) {
      throw new ChromeMcpRequestTimeout(
        `Chrome MCP "${name}" timed out after ${timeoutMs}ms. Session reset for reconnect.`,
        { cause: err },
      );
    }
    throw err;
  }
  const message = extractChromeMcpToolError(result, name, args);
  if (message) {
    if (name === "list_pages" && message.includes(STALE_SELECTED_PAGE_ERROR)) {
      await lease.requestReset();
      throw new ChromeMcpReconnectRequiredError(message);
    }
    const formatted = formatChromeMcpToolErrorMessage({
      profileName,
      options: profileOptions,
      toolName: name,
      message,
    });
    throw name === "list_pages" && CHROME_ATTACH_UNAVAILABLE_RE.test(message)
      ? new BrowserAttachUnavailableError(formatted)
      : new Error(formatted);
  }
  return result;
}

export async function callTargetTool(
  params: ChromeMcpTargetOperation,
  name: string,
  args: Record<string, unknown> | ((session: ChromeMcpSession) => Record<string, unknown>),
): Promise<ChromeMcpToolResult> {
  return await withChromeMcpTarget(params, async (target) => {
    const resolvedArgs = typeof args === "function" ? args(target.session) : args;
    return await target.callTool(name, { ...resolvedArgs, pageId: target.pageId });
  });
}

type ChromeMcpOperation = {
  session: ChromeMcpSession;
  requestCapMs?: number;
  profileOptions: NormalizedChromeMcpProfileOptions;
  callTool: (
    name: string,
    args: Record<string, unknown>,
    options?: RoutedCallOptions,
  ) => Promise<ChromeMcpToolResult>;
  listTargets: (
    options?: ChromeMcpCallOptions,
  ) => Promise<Array<{ page: ChromeMcpStructuredPage; targetId: string }>>;
};

export type ChromeMcpPinnedTarget = ChromeMcpOperation & {
  pageId: number;
  capturedDocument?: { uid: string; url?: unknown };
  assertDocumentAllowed?: (uid?: string, url?: unknown, deadline?: number) => Promise<string>;
};

export async function withChromeMcpLease<T>(
  profileName: string,
  profileOptions: ChromeMcpOptionsInput | undefined,
  options: ChromeMcpCallOptions & { allowPageCleanup?: true },
  operation: (operation: ChromeMcpOperation) => Promise<T>,
): Promise<T> {
  const normalizedProfileOptions = normalizeChromeMcpOptions(profileOptions);
  options.signal?.throwIfAborted();
  const lease = await getChromeMcpSessionOwner(profileName, normalizedProfileOptions).lease(
    options,
  );
  try {
    const signal = options.signal;
    if (signal?.aborted) {
      throw signal.reason ?? new Error("aborted");
    }
    const requestCapMs = resolveTimeoutMs("plugin.browser.mcp.request", 0) || undefined;
    const timeoutMs = options.timeoutMs ?? requestCapMs;
    const release = await getChromeMcpRoutingState(lease.session).operationPermits.acquire({
      signal,
      deadlineAtMs: timeoutMs !== undefined && timeoutMs > 0 ? Date.now() + timeoutMs : undefined,
    });
    if (!release) {
      if (signal?.aborted) {
        throw toErrorObject(
          signal.reason ?? new Error("aborted"),
          "Chrome MCP operation cancelled",
        );
      }
      throw new Error(
        `Chrome MCP operation timed out after ${timeoutMs}ms while waiting for another operation.`,
      );
    }
    let resetAfterCleanup = false;
    try {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("aborted");
      }
      if (
        !lease.temporary &&
        (!lease.owner.isCurrent(lease.session) || lease.session.transport.pid === null)
      ) {
        throw new BrowserProfileUnavailableError(
          `Chrome MCP session for profile "${redactChromeMcpProfileLabelForDiagnostic(profileName)}" changed before the operation could start. Run the browser command again to reconnect.`,
        );
      }
      const requestReset = async () => {
        if (options.allowPageCleanup) {
          resetAfterCleanup = true;
        } else {
          await resetFailedSession(lease);
        }
      };
      const routedLease = { session: lease.session, requestCapMs, requestReset };
      const call: ChromeMcpOperation["callTool"] = (name, args, callOptions = options) =>
        callTool(profileName, normalizedProfileOptions, name, args, callOptions, routedLease);
      return await operation({
        session: lease.session,
        requestCapMs,
        profileOptions: normalizedProfileOptions,
        callTool: call,
        listTargets: async (callOptions = options) =>
          registerChromeMcpTargets(
            lease.session,
            extractStructuredPages(await call("list_pages", {}, callOptions)),
          ),
      });
    } finally {
      try {
        if (resetAfterCleanup) {
          await resetFailedSession(lease);
        }
      } finally {
        release();
      }
    }
  } finally {
    await lease.release();
  }
}

export function registerChromeMcpTargets(
  session: ChromeMcpSession,
  pages: ChromeMcpStructuredPage[],
  options: { authoritative?: boolean } = {},
): Array<{ page: ChromeMcpStructuredPage; targetId: string }> {
  const routing = getChromeMcpRoutingState(session);
  const targetIdByPageId =
    options.authoritative === false ? new Map(routing.targetIdByPageId) : new Map<number, string>();
  const returnedPageIds = new Set<number>();
  const targets: Array<{ page: ChromeMcpStructuredPage; targetId: string }> = [];

  for (const page of pages) {
    if (returnedPageIds.has(page.id)) {
      throw new Error(`Chrome MCP returned duplicate numeric page id ${page.id}.`);
    }
    returnedPageIds.add(page.id);
    let targetId = routing.targetIdByPageId.get(page.id);
    if (!targetId) {
      targetId = `${CHROME_MCP_SESSION_TARGET_PREFIX}${routing.sessionNonce}:${routing.nextTargetHandleId}`;
      routing.nextTargetHandleId += 1;
    }
    targetIdByPageId.set(page.id, targetId);
    targets.push({ page, targetId });
  }
  for (const [pageId, targetId] of routing.targetIdByPageId) {
    if (!targetIdByPageId.has(pageId)) {
      routing.snapshotsByTarget.delete(targetId);
    }
  }
  routing.targetIdByPageId = targetIdByPageId;
  return targets;
}

export async function withChromeMcpTarget<T>(
  params: ChromeMcpTargetOperation,
  operation: (target: ChromeMcpPinnedTarget) => Promise<T>,
): Promise<T> {
  return await withChromeMcpLease(
    params.profileName,
    params.profile,
    params,
    async (sessionOperation) => {
      const routing = getChromeMcpRoutingState(sessionOperation.session);
      const pageId = [...routing.targetIdByPageId].find(
        ([, targetId]) => targetId === params.targetId,
      )?.[0];
      if (pageId === undefined) {
        throw new BrowserTabNotFoundError({ input: params.targetId });
      }
      const assertUrlAllowed = params.assertCurrentUrlAllowed;
      const readUrl = async (
        uid?: string,
        observedUrl?: unknown,
        deadline?: number,
      ): Promise<string> => {
        const remaining =
          deadline === undefined ? undefined : Math.ceil(deadline - performance.now());
        if (remaining !== undefined && remaining <= 0) {
          throw new Error("Browser field inspection timed out. Retry the snapshot.");
        }
        const url =
          observedUrl === undefined
            ? extractJsonMessage(
                await sessionOperation.callTool(
                  "evaluate_script",
                  {
                    pageId,
                    function: uid
                      ? "(root) => (root?.nodeType === 9 ? root : root?.ownerDocument) === document ? location.href : null"
                      : "() => location.href",
                    ...(uid ? { args: [uid] } : {}),
                    waitForStableDom: false,
                  },
                  {
                    signal: params.signal,
                    timeoutMs: remaining ?? params.timeoutMs,
                    preserveSessionOnTimeout: true,
                  },
                ),
              )
            : observedUrl;
        if (typeof url !== "string" || !url.trim()) {
          throw new ChromeMcpDocumentUnavailableError(
            "Could not verify the current page. Try again.",
          );
        }
        return url;
      };
      const assertDocumentAllowed = async (
        uid?: string,
        observedUrl?: unknown,
        deadline?: number,
      ): Promise<string> => {
        const url = await readUrl(uid, observedUrl, deadline);
        await assertUrlAllowed?.(url, params.signal);
        params.signal?.throwIfAborted();
        if ((await readUrl(uid, undefined, deadline)) !== url) {
          throw new ChromeMcpDocumentUnavailableError(
            "Document changed during URL policy check. Try again.",
          );
        }
        return url;
      };
      const target: ChromeMcpPinnedTarget = {
        ...sessionOperation,
        pageId,
        ...(assertUrlAllowed ? { assertDocumentAllowed } : {}),
      };
      await target.assertDocumentAllowed?.();
      const previousSnapshot = routing.snapshotsByTarget.get(params.targetId);
      try {
        const result = await operation(target);
        await target.assertDocumentAllowed?.(
          target.capturedDocument?.uid,
          target.capturedDocument?.url,
        );
        return result;
      } catch (error) {
        if (
          target.capturedDocument &&
          routing.snapshotsByTarget.get(params.targetId) !== previousSnapshot
        ) {
          routing.snapshotsByTarget.delete(params.targetId);
        }
        throw error;
      }
    },
  );
}
