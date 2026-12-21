import type { SessionWorkspaceStatResult } from "../../../api/types.ts";
import { markdownFileLinkFromAnchor } from "../../../components/markdown-file-links.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import type {
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";

type StatStatus = SessionWorkspaceStatResult["files"][number]["status"];
type Availability = StatStatus | "pending";
type Reference = { path: string; messageEntryId?: string };

const MAX_FILES_PER_REQUEST = 64;
const CACHE_STORAGE_KEY = "openclaw:file-link-availability:v1";
const CACHE_MAX_ENTRIES = 512;
const CACHED_UNLINK_CHECKS = {};

const checksByWorkspace = new WeakMap<
  SessionWorkspaceState,
  {
    scope: string;
    availability: Map<string, Availability>;
    waiting: Map<string, Set<HTMLElement>>;
  }
>();

let persistedMissingCache: Map<string, StatStatus> | null = null;

function readPersistedCache(): Map<string, StatStatus> {
  if (persistedMissingCache) {
    return persistedMissingCache;
  }
  const map = new Map<string, StatStatus>();
  try {
    const raw =
      typeof sessionStorage !== "undefined" ? sessionStorage.getItem(CACHE_STORAGE_KEY) : null;
    if (raw) {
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
    }
  } catch {
    // Ignore storage read failures in restricted environments.
  }
  persistedMissingCache = map;
  return map;
}

function recordPersistedStatus(key: string, status: StatStatus): void {
  const cache = readPersistedCache();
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
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify([...cache.entries()]));
    }
  } catch {
    // Ignore quota/storage errors.
  }
}

function fileLinkKey(sessionKey: string, messageEntryId: string | undefined, path: string): string {
  return JSON.stringify([sessionKey, messageEntryId ?? null, path]);
}

export function applyCachedFileLinkAvailability(
  state: Pick<SessionWorkspaceHost, "sessionWorkspaceReadDisabledReason">,
  workspaceSessionKey: string,
  links: HTMLElement[],
): HTMLElement[] {
  const cache = readPersistedCache();
  if (cache.size === 0) {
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
    const sessionKey = target.sessionKey ?? workspaceSessionKey;
    if (sessionKey === workspaceSessionKey && state.sessionWorkspaceReadDisabledReason) {
      return element;
    }
    const status =
      cache.get(fileLinkKey(sessionKey, target.messageEntryId, target.path)) ??
      cache.get(fileLinkKey(sessionKey, undefined, target.path));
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
  let checks = checksByWorkspace.get(workspace);
  if (!checks || checks.scope !== scope) {
    checks = { scope, availability: new Map(), waiting: new Map() };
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
    const target = markdownFileLinkFromAnchor(anchor);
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
        unavailableFileLinks.set(element, { anchor: previous.anchor, checks });
      } else {
        unlink(anchor, checks);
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
          const status = answer?.path === batch[index]?.path ? answer?.status : undefined;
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
            recordPersistedStatus(key, status);
            if (status === "missing") {
              targets?.forEach((node) => {
                const previous = unavailableFileLinks.get(node);
                if (previous) {
                  unavailableFileLinks.set(node, { anchor: previous.anchor, checks });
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
  { anchor: HTMLAnchorElement; checks: object }
>();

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

function unlink(anchor: HTMLAnchorElement, checks: object): HTMLElement | undefined {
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
  unavailableFileLinks.set(text, { anchor, checks });
  anchor.replaceWith(text);
  if (focused) {
    text.focus({ preventScroll: true });
  }
  return text;
}
