import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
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

type Workspace = Pick<SessionWorkspaceState, "sessionKey" | "agentId">;

const STORAGE_KEY = "openclaw.missingFileLinks.v1";
const MAX_STORED_LINKS = 512;
const REMEMBERED = {};

export const unavailableFileLinks = new WeakMap<
  HTMLElement,
  { anchor: HTMLAnchorElement; target: MarkdownFileLinkTarget | null; checks: object }
>();

let missingLinks: Set<unknown> | undefined;

function readMissingLinks(): Set<unknown> {
  if (!missingLinks) {
    missingLinks = new Set();
    try {
      missingLinks = new Set(JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "[]"));
    } catch {}
  }
  return missingLinks;
}

export function rememberFileLinks(answers: ReadonlyMap<string, boolean>): void {
  const links = readMissingLinks();
  for (const [key, missing] of answers) {
    links.delete(key);
    if (missing) {
      links.add(key);
    }
  }
  missingLinks = new Set([...links].slice(-MAX_STORED_LINKS));
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...missingLinks]));
  } catch {}
}

export function fileLinkOwnerScope(state: SessionWorkspaceHost): string | null {
  const gateway = state.settings?.gatewayUrl.trim();
  const account = readOfflineStorageScope(state);
  return gateway && account ? JSON.stringify([gatewayCredentialScope(gateway), account]) : null;
}

export function fileLinkAgentId(workspace: Workspace, sessionKey: string): string | undefined {
  return sessionKey === workspace.sessionKey
    ? workspace.agentId
    : parseAgentSessionKey(sessionKey)?.agentId;
}

export function rememberedFileLinkKey(
  ownerScope: string,
  workspace: Workspace,
  sessionKey: string,
  { path, messageEntryId }: { path: string; messageEntryId?: string },
  scope: string,
): string {
  return JSON.stringify([
    ownerScope,
    fileLinkAgentId(workspace, sessionKey),
    sessionKey,
    messageEntryId,
    path,
    scope,
  ]);
}

export function unlinkRememberedFileLinks(
  state: SessionWorkspaceHost,
  workspace: Workspace,
  links: HTMLElement[],
  scope = "",
): HTMLElement[] {
  const ownerScope = state.connected && readMissingLinks().size && fileLinkOwnerScope(state);
  if (!ownerScope) {
    return links;
  }
  return links.map((element) => {
    const target =
      element instanceof HTMLAnchorElement ? markdownFileLinkFromAnchor(element) : undefined;
    const sessionKey = target?.sessionKey ?? workspace.sessionKey;
    return target &&
      !target.documentRelative &&
      !(sessionKey === workspace.sessionKey && state.sessionWorkspaceReadDisabledReason) &&
      readMissingLinks().has(
        rememberedFileLinkKey(ownerScope, workspace, sessionKey, target, scope),
      )
      ? unlinkFile(element as HTMLAnchorElement, REMEMBERED, target)
      : element;
  });
}

export function unlinkFile(
  anchor: HTMLAnchorElement,
  checks: object,
  target: MarkdownFileLinkTarget | null = markdownFileLinkFromAnchor(anchor),
): HTMLElement {
  if (!anchor.isConnected) {
    return anchor;
  }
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
