import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { SessionWorkspaceStatResult } from "../../../api/types.ts";
import { readOfflineStorageScope } from "../../../app/boot-record.ts";
import {
  markdownFileLinkFromAnchor,
  type MarkdownFileLinkTarget,
} from "../../../components/markdown-file-links.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import type {
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";

type StatStatus = SessionWorkspaceStatResult["files"][number]["status"];
type Availability = StatStatus | "pending";
type Reference = { path: string; messageEntryId?: string };

const MAX_FILES_PER_REQUEST = 64;
const CACHE_STORAGE_KEY = "openclaw:file-link-availability:v2";
const CACHE_MAX_ENTRIES = 512;
const CACHED_UNLINK_CHECKS = {};

const checksByWorkspace = new WeakMap<
  SessionWorkspaceState,
  {
    scope: string;
    client: GatewayBrowserClient | null;
    connectionEpoch: number | undefined;
    ownerScope: string | null;
    availability: Map<string, Availability>;
    waiting: Map<string, Set<HTMLElement>>;
  }
>();

const persistedCaches = new WeakMap<
  Storage,
  { raw: string | null; map: Map<string, StatStatus> }
>();

function readSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function resolveFileLinkOwnerScope(
  state: Pick<SessionWorkspaceHost, "settings" | "client" | "connected">,
): string | null {
  const gateway = state.settings?.gatewayUrl?.trim();
  const account = readOfflineStorageScope({ client: state.client, connected: state.connected });
  if (!gateway || !account) {
    return null;
  }
  return JSON.stringify([gatewayCredentialScope(gateway), account]);
}

function readPersistedCache(): Map<string, StatStatus> | null {
  const storage = readSessionStorage();
  if (!storage) {
    return null;
  }
  let raw: string | null;
  try {
    raw = storage.getItem(CACHE_STORAGE_KEY);
  } catch {
    return null;
  }
  const cached = persistedCaches.get(storage);
  if (cached && cached.raw === raw) {
    return cached.map;
  }
  const map = new Map<string, StatStatus>();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (
            Array.isArray(entry) &&
            typeof entry[0] === "string" &&
            (entry[1] === "missing" || entry[1] === "file" || entry[1] === "directory")
          ) {
            map.set(entry[0], entry[1]);
          }
        }
      }
    } catch {
      // Ignore storage parse failures in restricted environments.
    }
  }
  persistedCaches.set(storage, { raw, map });
  return map;
}

function recordPersistedStatus(key: string, status: StatStatus): void {
  const storage = readSessionStorage();
  const cache = readPersistedCache();
  if (!storage || !cache) {
    return;
  }
  cache.delete(key);
  cache.set(key, status);
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
  try {
    const serialized = JSON.stringify([...cache.entries()]);
    storage.setItem(CACHE_STORAGE_KEY, serialized);
    persistedCaches.set(storage, { raw: serialized, map: cache });
  } catch {
    // Ignore quota/storage errors.
  }
}

function fileLinkKey(sessionKey: string, messageEntryId: string | undefined, path: string): string {
  return JSON.stringify([sessionKey, messageEntryId ?? null, path]);
}

function persistedFileLinkKey(
  ownerScope: string,
  agentId: string | undefined,
  sessionKey: string,
  messageEntryId: string | undefined,
  path: string,
  scope: string,
): string {
  return JSON.stringify([
    ownerScope,
    agentId ?? null,
    sessionKey,
    messageEntryId ?? null,
    path,
    scope,
  ]);
}

export function hasPendingFileLinkInViewport(
  workspace: SessionWorkspaceState | undefined,
  viewport: DOMRect,
): boolean {
  if (!workspace) {
    return false;
  }
  const checks = checksByWorkspace.get(workspace);
  if (!checks || checks.waiting.size === 0) {
    return false;
  }
  for (const targets of checks.waiting.values()) {
    for (const node of targets) {
      if (!node.isConnected || !node.hasAttribute("data-file-stat-pending")) {
        continue;
      }
      const box = node.getBoundingClientRect();
      if (box.bottom > viewport.top && box.top < viewport.bottom) {
        return true;
      }
    }
  }
  return false;
}

export function applyCachedFileLinkAvailability(
  state: Pick<
    SessionWorkspaceHost,
    "sessionWorkspaceReadDisabledReason" | "settings" | "client" | "connected"
  >,
  workspace: Pick<SessionWorkspaceState, "sessionKey" | "agentId">,
  links: HTMLElement[],
  scope = "",
): HTMLElement[] {
  if (!state.connected || !state.client) {
    return links;
  }
  const ownerScope = resolveFileLinkOwnerScope(state);
  if (!ownerScope) {
    return links;
  }
  const cache = readPersistedCache();
  if (!cache || cache.size === 0) {
    return links;
  }
  return links.map((element) => {
    if (!(element instanceof HTMLAnchorElement) || unavailableFileLinks.has(element)) {
      return element;
    }
    const target = markdownFileLinkFromAnchor(element);
    if (!target || target.documentRelative) {
      return element;
    }
    const sessionKey = target.sessionKey ?? workspace.sessionKey;
    if (sessionKey === workspace.sessionKey && state.sessionWorkspaceReadDisabledReason) {
      return element;
    }
    const agentId =
      sessionKey === workspace.sessionKey
        ? workspace.agentId
        : parseAgentSessionKey(sessionKey)?.agentId;
    const status =
      cache.get(
        persistedFileLinkKey(
          ownerScope,
          agentId,
          sessionKey,
          target.messageEntryId,
          target.path,
          scope,
        ),
      ) ??
      cache.get(
        persistedFileLinkKey(ownerScope, agentId, sessionKey, undefined, target.path, scope),
      );
    if (status === "missing") {
      return unlink(element, CACHED_UNLINK_CHECKS) ?? element;
    }
    return element;
  });
}

export async function checkFileLinkAvailability(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  links: HTMLElement[],
  scope = "",
) {
  const client = state.client;
  const connectionEpoch = state.connectionEpoch;
  const ownerScope = resolveFileLinkOwnerScope(state);
  let checks = checksByWorkspace.get(workspace);
  if (
    !checks ||
    checks.scope !== scope ||
    checks.client !== client ||
    checks.connectionEpoch !== connectionEpoch ||
    checks.ownerScope !== ownerScope
  ) {
    checks = {
      scope,
      client,
      connectionEpoch,
      ownerScope,
      availability: new Map(),
      waiting: new Map(),
    };
    checksByWorkspace.set(workspace, checks);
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
    const target = resolveFileLinkTarget(element, anchor, previous?.target);
    if (!target || target.documentRelative) {
      if (previous) {
        relink(element, previous.anchor);
      }
      continue;
    }
    const sessionKey = target.sessionKey ?? workspace.sessionKey;
    if (sessionKey === workspace.sessionKey && state.sessionWorkspaceReadDisabledReason) {
      if (previous) {
        relink(element, previous.anchor);
      }
      continue;
    }
    const key = fileLinkKey(sessionKey, target.messageEntryId, target.path);
    const known = availability.get(key);
    if (known === "missing") {
      if (previous) {
        unavailableFileLinks.set(element, { anchor: previous.anchor, target, checks });
      } else {
        unlink(anchor, checks, target);
      }
    } else if (known === "pending") {
      if (!previous) {
        anchor.setAttribute("data-file-stat-pending", "");
      }
      waiting.get(key)?.add(element);
    } else if (known !== undefined) {
      if (previous) {
        relink(element, previous.anchor);
      }
    } else {
      availability.set(key, "pending");
      if (!previous) {
        anchor.setAttribute("data-file-stat-pending", "");
      }
      waiting.set(key, new Set([element]));
      const request = requests.get(sessionKey) ?? { files: [], keys: [] };
      requests.set(sessionKey, request);
      request.files.push({
        path: target.path,
        ...(target.messageEntryId ? { messageEntryId: target.messageEntryId } : {}),
      });
      request.keys.push(key);
    }
  }
  const batches: Promise<void>[] = [];
  for (const [sessionKey, { files, keys }] of requests) {
    const agentId =
      sessionKey === workspace.sessionKey
        ? workspace.agentId
        : parseAgentSessionKey(sessionKey)?.agentId;
    for (let start = 0; start < files.length; start += MAX_FILES_PER_REQUEST) {
      const batch = files.slice(start, start + MAX_FILES_PER_REQUEST);
      const batchKeys = keys.slice(start, start + MAX_FILES_PER_REQUEST);
      const settle = (result: SessionWorkspaceStatResult | null) => {
        const stale =
          state.client !== client ||
          state.connectionEpoch !== connectionEpoch ||
          state.sessionWorkspaceState !== currentWorkspace ||
          checksByWorkspace.get(workspace) !== checks;
        for (const [index, key] of batchKeys.entries()) {
          const targets = waiting.get(key);
          waiting.delete(key);
          targets?.forEach((node) => node.removeAttribute("data-file-stat-pending"));
          if (stale) {
            continue;
          }
          const answer = result?.files[index];
          const ref = batch[index];
          const status = answer?.path === ref?.path ? answer?.status : undefined;
          if (!status) {
            availability.delete(key);
            targets?.forEach((node) => {
              const previous = unavailableFileLinks.get(node);
              if (previous) {
                relink(node, previous.anchor);
              }
            });
          } else {
            availability.set(key, status);
            if (ownerScope && ref) {
              recordPersistedStatus(
                persistedFileLinkKey(
                  ownerScope,
                  agentId,
                  sessionKey,
                  ref.messageEntryId,
                  ref.path,
                  scope,
                ),
                status,
              );
            }
            if (status === "missing") {
              targets?.forEach((node) => {
                const previous = unavailableFileLinks.get(node);
                if (previous) {
                  unavailableFileLinks.set(node, {
                    anchor: previous.anchor,
                    target: resolveFileLinkTarget(node, previous.anchor, previous.target),
                    checks,
                  });
                } else if (node instanceof HTMLAnchorElement) {
                  unlink(node, checks);
                }
              });
            } else {
              targets?.forEach((node) => {
                const previous = unavailableFileLinks.get(node);
                if (previous) {
                  relink(node, previous.anchor);
                }
              });
            }
          }
        }
      };
      batches.push(
        state.sessions.statFiles(sessionKey, batch, { agentId }).then(settle, () => settle(null)),
      );
    }
  }
  await Promise.all(batches);
}

const unavailableFileLinks = new WeakMap<
  HTMLElement,
  { anchor: HTMLAnchorElement; target: MarkdownFileLinkTarget | null; checks: object }
>();

function resolveFileLinkTarget(
  element: HTMLElement,
  anchor: HTMLAnchorElement,
  fallbackTarget?: MarkdownFileLinkTarget | null,
): MarkdownFileLinkTarget | null {
  if (element === anchor) {
    return markdownFileLinkFromAnchor(anchor);
  }
  const base = markdownFileLinkFromAnchor(anchor);
  if (!base) {
    return fallbackTarget ?? null;
  }
  const sessionKey =
    element.closest<HTMLElement>("[data-file-session-key]")?.dataset.fileSessionKey ??
    fallbackTarget?.sessionKey;
  const messageEntryId =
    element.closest<HTMLElement>("[data-file-entry-id]")?.dataset.fileEntryId ??
    (!sessionKey ? element.closest<HTMLElement>("[data-entry-id]")?.dataset.entryId : undefined) ??
    fallbackTarget?.messageEntryId;
  return {
    ...base,
    ...(sessionKey ? { sessionKey } : {}),
    ...(messageEntryId ? { messageEntryId } : {}),
  };
}

function relink(element: HTMLElement, anchor: HTMLAnchorElement) {
  unavailableFileLinks.delete(element);
  if (!element.isConnected) {
    return;
  }
  const focused = element.ownerDocument.activeElement === element;
  anchor.removeAttribute("data-file-stat-pending");
  anchor.append(...element.childNodes);
  element.replaceWith(anchor);
  if (focused) {
    anchor.focus({ preventScroll: true });
  }
}

function unlink(
  anchor: HTMLAnchorElement,
  checks: object,
  target: MarkdownFileLinkTarget | null = markdownFileLinkFromAnchor(anchor),
): HTMLElement | undefined {
  if (!anchor.isConnected) {
    return undefined;
  }
  anchor.removeAttribute("data-file-stat-pending");
  const text = document.createElement("span");
  text.dataset.filePath = anchor.dataset.filePath;
  text.append(...anchor.childNodes);
  const focused = anchor.ownerDocument.activeElement === anchor;
  if (focused) {
    text.tabIndex = -1;
  }
  unavailableFileLinks.set(text, { anchor, target, checks });
  anchor.replaceWith(text);
  if (focused) {
    text.focus({ preventScroll: true });
  }
  return text;
}
