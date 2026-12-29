import type { TerminalExitEvent } from "@openclaw/gateway-protocol";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import type { TerminalPanelAction } from "./terminal-panel-session-types.ts";

const TERMINAL_SESSIONS_KEY = "openclaw.terminal.sessions.v1";
const TERMINAL_ACTIONS_KEY = "openclaw.terminal.actions.v1";
const TERMINAL_RESTART_KEY = "openclaw.terminal.restart.v1:";

export function persistTerminalRestart(
  sessionId: string,
  scope: string | undefined,
  restart?: TerminalExitEvent["restart"],
): void {
  try {
    const key = TERMINAL_RESTART_KEY + sessionId;
    if (restart && scope && !scope.includes("?")) {
      globalThis.sessionStorage?.setItem(key, JSON.stringify({ scope, ...restart }));
    } else {
      globalThis.sessionStorage?.removeItem(key);
    }
  } catch {}
}

export function loadTerminalRestart(
  sessionId: string,
  scope: string | undefined,
): TerminalExitEvent["restart"] {
  try {
    const raw = globalThis.sessionStorage?.getItem(TERMINAL_RESTART_KEY + sessionId);
    const value: unknown = raw && JSON.parse(raw);
    if (
      !scope ||
      !isRecord(value) ||
      value.scope !== scope ||
      !nonEmptyString(value.agentId) ||
      !nonEmptyString(value.cwd)
    ) {
      return undefined;
    }
    const { agentId, cwd, owner } = value;
    if (owner === undefined) {
      return { agentId, cwd };
    }
    if (isRecord(owner) && nonEmptyString(owner.sessionKey) && nonEmptyString(owner.sessionId)) {
      return { agentId, cwd, owner: { sessionKey: owner.sessionKey, sessionId: owner.sessionId } };
    }
  } catch {}
  return undefined;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function catalogReference(value: unknown): CatalogSessionKey | null {
  if (!isRecord(value)) {
    return null;
  }
  return nonEmptyString(value.catalogId) &&
    nonEmptyString(value.hostId) &&
    nonEmptyString(value.threadId)
    ? {
        catalogId: value.catalogId,
        hostId: value.hostId,
        threadId: value.threadId,
        ...(nonEmptyString(value.sourceHomeId) ? { sourceHomeId: value.sourceHomeId } : {}),
      }
    : null;
}

function terminalAction(value: unknown): TerminalPanelAction | null {
  if (!isRecord(value)) {
    return null;
  }
  if (value.kind === "attach") {
    return nonEmptyString(value.sessionId) && typeof value.agentOwned === "boolean"
      ? {
          kind: "attach",
          sessionId: value.sessionId,
          agentOwned: value.agentOwned,
        }
      : null;
  }
  const agentId = value.agentId;
  if (agentId !== null && !nonEmptyString(agentId)) {
    return null;
  }
  if (value.kind === "restore" || value.kind === "open") {
    return { kind: value.kind, agentId };
  }
  if (value.kind === "catalog") {
    const catalog = catalogReference(value.catalog);
    return catalog ? { kind: "catalog", agentId, catalog } : null;
  }
  return null;
}

function loadPersistedArray(key: string): unknown[] {
  try {
    const raw = globalThis.sessionStorage?.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function loadPersistedTerminalSessionIds(scope = ""): string[] {
  return loadPersistedArray(TERMINAL_SESSIONS_KEY + scope).filter(nonEmptyString);
}

export function persistTerminalSessionIds(ids: readonly string[], scope = ""): void {
  try {
    globalThis.sessionStorage?.setItem(TERMINAL_SESSIONS_KEY + scope, JSON.stringify(ids));
  } catch {}
}

export function loadPersistedTerminalActions(): TerminalPanelAction[] {
  return loadPersistedArray(TERMINAL_ACTIONS_KEY).flatMap((value) => terminalAction(value) ?? []);
}

export function persistTerminalActions(actions: readonly TerminalPanelAction[]): void {
  try {
    if (actions.length === 0) {
      globalThis.sessionStorage?.removeItem(TERMINAL_ACTIONS_KEY);
      return;
    }
    globalThis.sessionStorage?.setItem(TERMINAL_ACTIONS_KEY, JSON.stringify(actions));
  } catch {}
}
