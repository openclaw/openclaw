import type { QueueMode } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { normalizeAgentId, toAgentStoreSessionKey } from "../routing/session-key.js";
import type { TuiPendingImageAttachment } from "./tui-image-attachments.js";
import { resolveEditorSubmitAction, type TuiSubmitAction } from "./tui-submit.js";
import type { TuiBusyEnterMode } from "./tui-types.js";

export type TuiQueuedSessionScope = {
  agentId: string;
  sessionKey: string;
};

export type TuiQueuedEntry = TuiQueuedSessionScope & {
  action: TuiSubmitAction;
  raw: string;
  text: string;
  attachments: readonly TuiPendingImageAttachment[];
  awaitingConsent?: boolean;
};

export type TuiBusyEnterPolicy = {
  holdLocally: boolean;
  queueMode?: QueueMode;
};

export function resolveTuiBusyEnterPolicy(
  preference: TuiBusyEnterMode | undefined,
  effectiveMode: QueueMode | undefined,
): TuiBusyEnterPolicy {
  if (preference === undefined || preference === "auto") {
    return { holdLocally: effectiveMode === "followup" };
  }
  const wanted: QueueMode = preference === "queue" ? "followup" : "steer";
  return {
    holdLocally: preference === "queue",
    ...(effectiveMode !== undefined && effectiveMode !== wanted ? { queueMode: wanted } : {}),
  };
}

export function isSameTuiQueueScope(
  left: TuiQueuedSessionScope | undefined,
  right: TuiQueuedSessionScope,
): boolean {
  return left !== undefined && queueScopeKey(left) === queueScopeKey(right);
}

export function queueScopeKey({ agentId, sessionKey }: TuiQueuedSessionScope): string {
  const agent = normalizeAgentId(agentId);
  return JSON.stringify([
    agent,
    sessionKey === "global"
      ? sessionKey
      : toAgentStoreSessionKey({ agentId: agent, requestKey: sessionKey }),
  ]);
}

export function createTuiMessageQueue() {
  const queues = new Map<string, { entries: TuiQueuedEntry[]; paused: boolean }>();

  const find = (scope: TuiQueuedSessionScope) => queues.get(queueScopeKey(scope));
  const open = (scope: TuiQueuedSessionScope) => {
    const key = queueScopeKey(scope);
    let queue = queues.get(key);
    if (!queue) {
      queue = { entries: [], paused: false };
      queues.set(key, queue);
    }
    return queue;
  };
  const dropIfEmpty = (scope: TuiQueuedSessionScope) => {
    if (find(scope)?.entries.length === 0) {
      queues.delete(queueScopeKey(scope));
    }
  };

  return {
    enqueue(entry: TuiQueuedEntry): void {
      open(entry).entries.push(entry);
    },
    list(scope: TuiQueuedSessionScope): readonly TuiQueuedEntry[] {
      return find(scope)?.entries ?? [];
    },
    shift(scope: TuiQueuedSessionScope): TuiQueuedEntry | undefined {
      const entry = find(scope)?.entries.shift();
      dropIfEmpty(scope);
      return entry;
    },
    remove(entry: TuiQueuedEntry): void {
      const entries = find(entry)?.entries;
      const index = entries?.indexOf(entry) ?? -1;
      if (index >= 0) {
        entries?.splice(index, 1);
        dropIfEmpty(entry);
      }
    },
    restoreUnsent(entry: TuiQueuedEntry): void {
      const queue = open(entry);
      queue.entries.unshift(entry);
      queue.paused = true;
    },
    isPaused(scope: TuiQueuedSessionScope): boolean {
      return find(scope)?.paused === true;
    },
    setPaused(scope: TuiQueuedSessionScope, paused: boolean): void {
      const queue = find(scope);
      if (queue) {
        queue.paused = paused;
      }
    },
    clear(scope: TuiQueuedSessionScope): void {
      queues.delete(queueScopeKey(scope));
    },
    takeAll(): TuiQueuedEntry[] {
      const entries = [...queues.values()].flatMap((queue) => queue.entries);
      queues.clear();
      return entries;
    },
    count(): number {
      let total = 0;
      for (const { entries } of queues.values()) {
        total += entries.length;
      }
      return total;
    },
    migrateSession(from: TuiQueuedSessionScope, to: TuiQueuedSessionScope): void {
      const source = find(from);
      if (!source || queueScopeKey(from) === queueScopeKey(to)) {
        return;
      }
      queues.delete(queueScopeKey(from));
      const target = open(to);
      target.entries.push(...source.entries.map((entry) => Object.assign(entry, to)));
      target.paused ||= source.paused;
    },
    recallForEditor(
      scope: TuiQueuedSessionScope,
      draft: string,
      attachmentRoom: number,
      intent?: "message",
    ): Pick<TuiQueuedEntry, "action" | "raw" | "attachments"> | undefined {
      const entries = find(scope)?.entries;
      const last = entries?.at(-1);
      if (!entries || !last) {
        return undefined;
      }
      let start = entries.length - 1;
      if (last.action === "message") {
        if (draft && resolveEditorSubmitAction(draft, intent) !== "message") {
          return undefined;
        }
        let room = attachmentRoom - last.attachments.length;
        while (start > 0) {
          const previous = entries[start - 1];
          if (previous?.action !== "message" || previous.attachments.length > room) {
            break;
          }
          room -= previous.attachments.length;
          start -= 1;
        }
      } else if (draft) {
        return undefined;
      }
      if (last.attachments.length > attachmentRoom) {
        return undefined;
      }
      const recalled = entries.splice(start);
      dropIfEmpty(scope);
      return {
        action: last.action,
        raw: [...recalled.map((entry) => entry.raw), ...(draft ? [draft] : [])]
          .filter(Boolean)
          .join("\n"),
        attachments: recalled.flatMap((entry) => entry.attachments),
      };
    },
  };
}
