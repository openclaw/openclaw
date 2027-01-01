import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import type { TerminalPanelAction } from "./terminal-panel-session-types.ts";

const TERMINAL_SESSIONS_KEY = "openclaw.terminal.sessions.v1";
const TERMINAL_ACTIONS_KEY = "openclaw.terminal.actions.v1";
const TERMINAL_DETAILS_KEY = "openclaw.terminal.details.v1";

export type TerminalSessionDetails = { id: string; name: string; inputUncertain: boolean };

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

function terminalStorage(durable: boolean): Storage | undefined {
  return durable ? globalThis.localStorage : globalThis.sessionStorage;
}

function loadPersistedArray(key: string, durable = false): unknown[] {
  try {
    const raw = terminalStorage(durable)?.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function loadPersistedTerminalSessionIds(scope = "", durable = false): string[] {
  return loadPersistedArray(TERMINAL_SESSIONS_KEY + scope, durable).filter(nonEmptyString);
}

export function persistTerminalSessionIds(
  ids: readonly string[],
  scope = "",
  durable = false,
): void {
  try {
    terminalStorage(durable)?.setItem(TERMINAL_SESSIONS_KEY + scope, JSON.stringify(ids));
  } catch {}
}

export function loadTerminalSessionDetails(scope = ""): Map<string, TerminalSessionDetails> {
  const details = new Map<string, TerminalSessionDetails>();
  for (const value of loadPersistedArray(TERMINAL_DETAILS_KEY + scope, true)) {
    if (isRecord(value) && nonEmptyString(value.id) && nonEmptyString(value.name)) {
      details.set(value.id, {
        id: value.id,
        name: value.name,
        inputUncertain: value.inputUncertain === true,
      });
    }
  }
  return details;
}

export function persistTerminalSessionDetails(
  details: readonly TerminalSessionDetails[],
  scope = "",
): void {
  try {
    terminalStorage(true)?.setItem(TERMINAL_DETAILS_KEY + scope, JSON.stringify(details));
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
