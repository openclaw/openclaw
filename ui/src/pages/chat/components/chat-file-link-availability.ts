import { computeBackoff } from "@openclaw/retry";
import type { SessionWorkspaceStatResult } from "../../../api/types.ts";
import { markdownFileLinkFromAnchor } from "../../../components/markdown-file-links.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import type {
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";

type Availability = SessionWorkspaceStatResult["files"][number]["status"] | "pending";
type Reference = { path: string; messageEntryId?: string };

const MAX_FILES_PER_REQUEST = 64;
const MAX_TRANSIENT_RETRIES = 2;
const MAX_DEFERRED_RETRIES = 2;
const TRANSIENT_RETRY_DELAY_MS = 1_000;
const TRANSIENT_RETRY_MAX_DELAY_MS = 4_000;
type AvailabilityChecks = {
  scope: string;
  availability: Map<string, Availability>;
  waiting: Map<string, Set<HTMLAnchorElement>>;
  transientRetries: Map<string, number>;
  deferredRetries: Map<string, number>;
  deferredDueAt: Map<string, number>;
  retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  retryTimerDue: number | undefined;
  finalTurns: Promise<void>;
};
const checksByWorkspace = new WeakMap<SessionWorkspaceState, AvailabilityChecks>();

function rotateRetryOrder(items: unknown[]) {
  if (items.length > 1) {
    items.push(items.shift()!);
  }
}

function retireFileLinkAvailability(workspace: SessionWorkspaceState) {
  const checks = checksByWorkspace.get(workspace);
  if (!checks) {
    return;
  }
  if (checks.retryTimer !== undefined) {
    globalThis.clearTimeout(checks.retryTimer);
  }
  checksByWorkspace.delete(workspace);
}

export async function checkFileLinkAvailability(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  links: HTMLElement[],
  scope = "",
) {
  if (workspace.fileLinksRetired) {
    return;
  }
  let checks = checksByWorkspace.get(workspace);
  if (!checks || checks.scope !== scope) {
    if (checks?.retryTimer !== undefined) {
      globalThis.clearTimeout(checks.retryTimer);
    }
    checks = {
      scope,
      availability: new Map(),
      waiting: new Map(),
      transientRetries: new Map(),
      deferredRetries: new Map(),
      deferredDueAt: new Map(),
      retryTimer: undefined,
      retryTimerDue: undefined,
      finalTurns: Promise.resolve(),
    };
    checksByWorkspace.set(workspace, checks);
    workspace.retireFileLinks = () => retireFileLinkAvailability(workspace);
  }
  const { availability, waiting } = checks;
  const currentWorkspace = state.sessionWorkspaceState;
  const requests = new Map<string, { files: Reference[]; keys: string[] }>();
  for (const element of links) {
    const previous = unavailableFileLinks.get(element);
    if (previous?.checks === checks) {
      continue;
    }
    const anchor = previous?.anchor ?? element;
    if (!(anchor instanceof HTMLAnchorElement)) {
      continue;
    }
    if (previous) {
      const focused = element.ownerDocument.activeElement === element;
      anchor.append(...element.childNodes);
      element.replaceWith(anchor);
      if (focused) {
        anchor.focus({ preventScroll: true });
      }
      unavailableFileLinks.delete(element);
    }
    const target = markdownFileLinkFromAnchor(anchor);
    if (!target || target.documentRelative) {
      continue;
    }
    const sessionKey = target.sessionKey ?? workspace.sessionKey;
    if (sessionKey === workspace.sessionKey && state.sessionWorkspaceReadDisabledReason) {
      continue;
    }
    const key = JSON.stringify([sessionKey, target.messageEntryId ?? null, target.path]);
    const known = availability.get(key);
    if (known === "missing") {
      unlink(anchor, checks);
    } else if (known === "pending") {
      waiting.get(key)?.add(anchor);
    } else if (known === undefined) {
      availability.set(key, "pending");
      waiting.set(key, new Set([anchor]));
      const request = requests.get(sessionKey) ?? { files: [], keys: [] };
      requests.set(sessionKey, request);
      request.files.push({
        path: target.path,
        ...(target.messageEntryId ? { messageEntryId: target.messageEntryId } : {}),
      });
      request.keys.push(key);
    }
  }
  const retired = () =>
    workspace.fileLinksRetired === true ||
    state.sessionWorkspaceState !== currentWorkspace ||
    checksByWorkspace.get(workspace) !== checks;
  const scheduleDeferredRetry = () => {
    if (checks.deferredDueAt.size === 0) {
      return;
    }
    const nextDue = Math.min(...checks.deferredDueAt.values());
    if (
      checks.retryTimer !== undefined &&
      checks.retryTimerDue !== undefined &&
      checks.retryTimerDue <= nextDue
    ) {
      return;
    }
    if (checks.retryTimer !== undefined) {
      globalThis.clearTimeout(checks.retryTimer);
    }
    checks.retryTimerDue = nextDue;
    const delayMs = Math.max(0, nextDue - Date.now());
    checks.retryTimer = globalThis.setTimeout(() => {
      checks.retryTimer = undefined;
      checks.retryTimerDue = undefined;
      if (retired()) {
        return;
      }
      const now = Date.now();
      const keys = [...checks.deferredDueAt.entries()]
        .filter(([, dueAt]) => dueAt <= now)
        .map(([key]) => key);
      rotateRetryOrder(keys);
      const retryLinks: HTMLAnchorElement[] = [];
      for (const key of keys) {
        const anchors = checks.waiting.get(key);
        checks.waiting.delete(key);
        checks.availability.delete(key);
        checks.deferredDueAt.delete(key);
        if (anchors) {
          retryLinks.push(...anchors);
        }
      }
      scheduleDeferredRetry();
      if (retryLinks.length > 0) {
        void checkFileLinkAvailability(state, workspace, retryLinks, scope);
      }
    }, delayMs);
  };
  type AvailabilityBatch = {
    sessionKey: string;
    agentId: string | undefined;
    batch: Reference[];
    batchKeys: string[];
  };
  const batches: AvailabilityBatch[] = [];
  for (const [sessionKey, { files, keys }] of requests) {
    const agentId =
      sessionKey === workspace.sessionKey
        ? workspace.agentId
        : parseAgentSessionKey(sessionKey)?.agentId;
    for (let start = 0; start < files.length; start += MAX_FILES_PER_REQUEST) {
      batches.push({
        sessionKey,
        agentId,
        batch: files.slice(start, start + MAX_FILES_PER_REQUEST),
        batchKeys: keys.slice(start, start + MAX_FILES_PER_REQUEST),
      });
    }
  }
  if (batches.length === 0) {
    return;
  }
  const finalTurns: AvailabilityBatch[] = [];
  const runBatch = async (
    sessionKey: string,
    agentId: string | undefined,
    initialBatch: Reference[],
    initialBatchKeys: string[],
  ) => {
    let batch = initialBatch;
    let batchKeys = initialBatchKeys;
    while (!retired()) {
      const settle = (
        result: SessionWorkspaceStatResult | null,
      ): Array<{ reference: Reference; key: string }> => {
        if (retired()) {
          return [];
        }
        const transient: Array<{ reference: Reference; key: string }> = [];
        for (const [index, key] of batchKeys.entries()) {
          const answer = result?.files[index];
          const status = answer?.path === batch[index]?.path ? answer?.status : undefined;
          const anchors = waiting.get(key);
          waiting.delete(key);
          if (!status) {
            checks.transientRetries.delete(key);
            checks.deferredRetries.delete(key);
            checks.deferredDueAt.delete(key);
            availability.delete(key);
            continue;
          }
          if (answer?.retryable === true) {
            const attempts = (checks.transientRetries.get(key) ?? 0) + 1;
            if (attempts <= MAX_TRANSIENT_RETRIES) {
              checks.transientRetries.set(key, attempts);
              availability.set(key, "pending");
              waiting.set(key, new Set(anchors ?? []));
              transient.push({ reference: batch[index]!, key });
              continue;
            }
            checks.transientRetries.delete(key);
            const deferredAttempts = (checks.deferredRetries.get(key) ?? 0) + 1;
            if (deferredAttempts <= MAX_DEFERRED_RETRIES) {
              checks.deferredRetries.set(key, deferredAttempts);
              const delayMs = computeBackoff(
                {
                  initialMs: TRANSIENT_RETRY_DELAY_MS,
                  maxMs: TRANSIENT_RETRY_MAX_DELAY_MS,
                  factor: 2,
                  jitter: 0,
                },
                deferredAttempts,
              );
              checks.deferredDueAt.set(key, Date.now() + delayMs);
              availability.set(key, "pending");
              waiting.set(key, new Set(anchors ?? []));
              scheduleDeferredRetry();
              continue;
            }
            checks.deferredRetries.delete(key);
            checks.deferredDueAt.delete(key);
            availability.set(key, "unknown");
            continue;
          }
          checks.transientRetries.delete(key);
          checks.deferredRetries.delete(key);
          checks.deferredDueAt.delete(key);
          availability.set(key, status);
          if (status === "missing") {
            anchors?.forEach((anchor) => unlink(anchor, checks));
          }
        }
        return transient;
      };
      const unresolved = await state.sessions
        .statFiles(sessionKey, batch, { agentId })
        .then(settle, () => settle(null));
      const retry: typeof unresolved = [];
      for (const item of unresolved) {
        // Batch order cannot isolate a link: the Gateway regroups paths by workspace.
        if (
          checks.transientRetries.get(item.key) === MAX_TRANSIENT_RETRIES &&
          checks.deferredRetries.get(item.key) === MAX_DEFERRED_RETRIES
        ) {
          finalTurns.push({
            sessionKey,
            agentId,
            batch: [item.reference],
            batchKeys: [item.key],
          });
        } else {
          retry.push(item);
        }
      }
      if (retired() || retry.length === 0) {
        break;
      }
      rotateRetryOrder(retry);
      batch = retry.map(({ reference }) => reference);
      batchKeys = retry.map(({ key }) => key);
    }
  };
  await Promise.all(
    batches.map(({ sessionKey, agentId, batch, batchKeys }) =>
      runBatch(sessionKey, agentId, batch, batchKeys),
    ),
  );
  if (finalTurns.length === 0) {
    return;
  }
  // The Gateway probes one path per workspace at a time, so parallel turns would share a deadline.
  checks.finalTurns = checks.finalTurns.then(async () => {
    for (const { sessionKey, agentId, batch, batchKeys } of finalTurns) {
      await runBatch(sessionKey, agentId, batch, batchKeys);
    }
  });
  await checks.finalTurns;
}

const unavailableFileLinks = new WeakMap<
  HTMLElement,
  { anchor: HTMLAnchorElement; checks: object }
>();

function unlink(anchor: HTMLAnchorElement, checks: object) {
  if (!anchor.isConnected) {
    return;
  }
  const text = document.createElement("span");
  text.dataset.filePath = anchor.dataset.filePath;
  text.append(...anchor.childNodes);
  const focused = anchor.ownerDocument.activeElement === anchor;
  if (focused) {
    text.tabIndex = -1;
  }
  unavailableFileLinks.set(text, { anchor, checks });
  anchor.replaceWith(text);
  if (focused) {
    text.focus({ preventScroll: true });
  }
}
