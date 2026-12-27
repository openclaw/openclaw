import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { SessionWorkspaceStatResult } from "../../../api/types.ts";
import {
  markdownFileLinkFromAnchor,
  type MarkdownFileLinkTarget,
} from "../../../components/markdown-file-links.ts";
import {
  fileLinkAgentId,
  fileLinkOwnerScope,
  rememberFileLinks,
  rememberedFileLinkKey,
  unavailableFileLinks,
  unlinkFile,
} from "./chat-missing-file-links.ts";
import type {
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";

type Availability = SessionWorkspaceStatResult["files"][number]["status"] | "pending";
type Reference = { path: string; messageEntryId?: string };

const MAX_FILES_PER_REQUEST = 64;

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

function fileLinkKey(sessionKey: string, messageEntryId: string | undefined, path: string): string {
  return JSON.stringify([sessionKey, messageEntryId ?? null, path]);
}

export async function checkFileLinkAvailability(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  links: HTMLElement[],
  scope = "",
) {
  const client = state.client;
  const connectionEpoch = state.connectionEpoch;
  const ownerScope = fileLinkOwnerScope(state);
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
        unlinkFile(anchor, checks, target);
      }
    } else if (known === "pending") {
      waiting.get(key)?.add(element);
    } else if (known !== undefined) {
      if (previous) {
        relink(element, previous.anchor);
      }
    } else {
      availability.set(key, "pending");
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
    const agentId = fileLinkAgentId(workspace, sessionKey);
    for (let start = 0; start < files.length; start += MAX_FILES_PER_REQUEST) {
      const batch = files.slice(start, start + MAX_FILES_PER_REQUEST);
      const batchKeys = keys.slice(start, start + MAX_FILES_PER_REQUEST);
      const settle = (result: SessionWorkspaceStatResult | null) => {
        const stale =
          state.client !== client ||
          state.connectionEpoch !== connectionEpoch ||
          state.sessionWorkspaceState !== currentWorkspace ||
          checksByWorkspace.get(workspace) !== checks;
        const answers = new Map<string, boolean>();
        for (const [index, key] of batchKeys.entries()) {
          const targets = waiting.get(key);
          waiting.delete(key);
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
              answers.set(
                rememberedFileLinkKey(ownerScope, workspace, sessionKey, ref, scope),
                status === "missing",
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
                  unlinkFile(node, checks);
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
        if (answers.size) {
          rememberFileLinks(answers);
        }
      };
      batches.push(
        state.sessions.statFiles(sessionKey, batch, { agentId }).then(settle, () => settle(null)),
      );
    }
  }
  await Promise.all(batches);
}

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
  anchor.append(...element.childNodes);
  element.replaceWith(anchor);
  if (focused) {
    anchor.focus({ preventScroll: true });
  }
}
