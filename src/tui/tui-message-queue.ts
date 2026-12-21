import type { QueueMode } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { normalizeQueueMode } from "../auto-reply/reply/queue/normalize.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId, toAgentStoreSessionKey } from "../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { parseTuiCommandFast, resolveTuiCommandDescriptor } from "./tui-command-rows.js";
import type { TuiBusyEnterMode } from "./tui-types.js";

export type TuiQueuedEntryKind = "message" | "command" | "local-shell";

export type TuiQueuedSessionScope = {
  agentId: string;
  sessionKey: string;
};

export type TuiQueuedEntry = {
  id: number;
  kind: TuiQueuedEntryKind;
  text: string;
  agentId: string;
  sessionKey: string;
};

export type TuiQueuedRecallResult = {
  recalledText: string;
  entries: TuiQueuedEntry[];
};

function queueScopeKey(scope: TuiQueuedSessionScope): string {
  const agentId = normalizeAgentId(scope.agentId);
  const key = scope.sessionKey;
  return JSON.stringify([
    agentId,
    key === "global" ? key : toAgentStoreSessionKey({ agentId, requestKey: key }),
  ]);
}

function normalizedQueueMode(value: unknown): QueueMode | undefined {
  return typeof value === "string" ? normalizeQueueMode(value) : undefined;
}

export function resolveTuiEffectiveQueueMode(params: {
  override?: TuiBusyEnterMode;
  sessionMode?: unknown;
  effectiveMode?: unknown;
  config?: OpenClawConfig;
}): QueueMode {
  if (params.override === "steer") {
    return "steer";
  }
  if (params.override === "queue") {
    return "followup";
  }
  const configuredMode =
    normalizedQueueMode(params.config?.messages?.queue?.byChannel?.[INTERNAL_MESSAGE_CHANNEL]) ??
    normalizedQueueMode(params.config?.messages?.queue?.mode);
  return (
    normalizedQueueMode(params.sessionMode) ??
    normalizedQueueMode(params.effectiveMode) ??
    configuredMode ??
    "steer"
  );
}

export function shouldQueueTuiSlashCommand(raw: string): boolean {
  const parsed = parseTuiCommandFast(raw);
  if (!parsed.name) {
    return false;
  }
  const descriptor = resolveTuiCommandDescriptor(parsed.name);
  return !descriptor?.handler;
}

export function createTuiMessageQueue() {
  const queues = new Map<string, TuiQueuedEntry[]>();
  let nextId = 1;

  const entriesFor = (scope: TuiQueuedSessionScope): TuiQueuedEntry[] | undefined =>
    queues.get(queueScopeKey(scope));

  return {
    enqueue(entry: Omit<TuiQueuedEntry, "id">): TuiQueuedEntry {
      const scopeKey = queueScopeKey(entry);
      const item: TuiQueuedEntry = {
        id: nextId++,
        kind: entry.kind,
        text: entry.text,
        agentId: normalizeAgentId(entry.agentId),
        sessionKey: entry.sessionKey,
      };
      const list = queues.get(scopeKey);
      if (list) {
        list.push(item);
      } else {
        queues.set(scopeKey, [item]);
      }
      return item;
    },
    list(scope: TuiQueuedSessionScope): readonly TuiQueuedEntry[] {
      return entriesFor(scope) ?? [];
    },
    count(scope: TuiQueuedSessionScope): number {
      return entriesFor(scope)?.length ?? 0;
    },
    hasQueued(scope: TuiQueuedSessionScope): boolean {
      return (entriesFor(scope)?.length ?? 0) > 0;
    },
    peek(scope: TuiQueuedSessionScope): TuiQueuedEntry | undefined {
      return entriesFor(scope)?.[0];
    },
    shift(scope: TuiQueuedSessionScope): TuiQueuedEntry | undefined {
      const scopeKey = queueScopeKey(scope);
      const list = queues.get(scopeKey);
      if (!list || list.length === 0) {
        return undefined;
      }
      const next = list.shift();
      if (list.length === 0) {
        queues.delete(scopeKey);
      }
      return next;
    },
    clear(scope: TuiQueuedSessionScope): TuiQueuedEntry[] {
      const scopeKey = queueScopeKey(scope);
      const list = queues.get(scopeKey);
      if (!list || list.length === 0) {
        return [];
      }
      queues.delete(scopeKey);
      return list;
    },
    migrateSession(from: TuiQueuedSessionScope, to: TuiQueuedSessionScope): void {
      const fromKey = queueScopeKey(from);
      const toKey = queueScopeKey(to);
      if (fromKey === toKey) {
        return;
      }
      const source = queues.get(fromKey);
      if (!source || source.length === 0) {
        return;
      }
      queues.delete(fromKey);
      const normalizedAgentId = normalizeAgentId(to.agentId);
      const migrated: TuiQueuedEntry[] = [];
      for (const item of source) {
        migrated.push({
          id: item.id,
          kind: item.kind,
          text: item.text,
          agentId: normalizedAgentId,
          sessionKey: to.sessionKey,
        });
      }
      const target = queues.get(toKey);
      if (target) {
        target.push(...migrated);
      } else {
        queues.set(toKey, migrated);
      }
    },
    recallForEditor(
      scope: TuiQueuedSessionScope,
      currentDraft: string,
    ): TuiQueuedRecallResult | null {
      const scopeKey = queueScopeKey(scope);
      const list = queues.get(scopeKey);
      if (!list || list.length === 0) {
        return null;
      }
      const hasDraft = currentDraft.trim().length > 0;
      const nonShell = list.filter((entry) => entry.kind !== "local-shell");
      let recalled: TuiQueuedEntry[];
      let remaining: TuiQueuedEntry[];
      if (nonShell.length > 0) {
        recalled = nonShell;
        remaining = list.filter((entry) => entry.kind === "local-shell");
      } else if (!hasDraft) {
        recalled = [...list];
        remaining = [];
      } else {
        return null;
      }
      if (remaining.length > 0) {
        queues.set(scopeKey, remaining);
      } else {
        queues.delete(scopeKey);
      }
      const recalledBody = recalled.map((entry) => entry.text).join("\n");
      const recalledText =
        currentDraft.length > 0 ? `${recalledBody}\n${currentDraft}` : recalledBody;
      return { recalledText, entries: recalled };
    },
  };
}

export type TuiMessageQueue = ReturnType<typeof createTuiMessageQueue>;
