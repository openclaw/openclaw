import type { QueueMode } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { isAbortRequestText } from "../auto-reply/reply/abort-primitives.js";
import { isTuiBtwCommand } from "./tui-command-rows.js";
import type { TuiEditorSubmit } from "./tui-editor-submit.js";
import type { TuiPendingImageAttachment } from "./tui-image-attachments.js";
import {
  createTuiMessageQueue,
  isSameTuiQueueScope,
  resolveTuiBusyEnterPolicy,
  type TuiQueuedEntry,
  type TuiQueuedSessionScope,
} from "./tui-message-queue.js";
import { hasPendingSubmit } from "./tui-submit-state.js";
import type { TuiSubmitAction } from "./tui-submit.js";
import type { TuiStateAccess } from "./tui-types.js";

type TuiBusyQueueContext = {
  state: TuiStateAccess;
  canDispatch: () => boolean;
  awaitsAnswer: () => boolean;
  shouldQueueCommand: (command: string) => boolean;
  allowLocalShell: () => Promise<boolean>;
  takeAttachments: (command?: string) => TuiPendingImageAttachment[];
  sendMessage: (text: string, input: TuiEditorSubmit) => Promise<void>;
  runCommand: (text: string, input: TuiEditorSubmit) => Promise<void>;
  runLocalShell: (line: string) => Promise<void>;
  abortTurn: () => Promise<void>;
  onChange: (entries: readonly TuiQueuedEntry[], paused: boolean) => void;
  onError: (action: TuiSubmitAction, error: unknown) => void;
};

export function createTuiBusyQueue(context: TuiBusyQueueContext) {
  const { state } = context;
  const queue = createTuiMessageQueue();
  let scheduled = false;
  let dispatching: TuiQueuedEntry | undefined;
  let interrupting: TuiQueuedSessionScope | undefined;
  let holdDraft = false;
  let runningShell: object | undefined;

  const currentScope = (): TuiQueuedSessionScope => ({
    agentId: state.currentAgentId,
    sessionKey: state.currentSessionKey,
  });
  const policy = () =>
    resolveTuiBusyEnterPolicy(state.busyEnterMode, state.sessionInfo.effectiveQueueMode);
  const hasQueued = () => queue.list(currentScope()).length > 0;
  const isDispatching = () => isSameTuiQueueScope(dispatching, currentScope());
  const isTurnBusy = () =>
    isDispatching() || Boolean(state.activeChatRunId) || hasPendingSubmit(state);

  const refresh = () => {
    const scope = currentScope();
    context.onChange(queue.list(scope), queue.isPaused(scope));
  };

  const nextReady = (): boolean => {
    if (queue.count() === 0) {
      return false;
    }
    const scope = currentScope();
    const next = queue.list(scope)[0];
    if (
      !next ||
      next.awaitingConsent ||
      isDispatching() ||
      isSameTuiQueueScope(interrupting, scope) ||
      runningShell ||
      queue.isPaused(scope) ||
      hasPendingSubmit(state) ||
      !context.canDispatch()
    ) {
      return false;
    }
    return !state.activeChatRunId || (next.action === "message" && !policy().holdLocally);
  };

  const dispatch = async (entry: TuiQueuedEntry) => {
    const restore = () => {
      queue.restoreUnsent(entry);
      refresh();
    };
    if (entry.action === "local shell") {
      const run = {};
      runningShell = run;
      await context.runLocalShell(entry.text).finally(() => {
        if (runningShell === run) {
          runningShell = undefined;
        }
      });
      return;
    }
    const { queueMode } = policy();
    const input: TuiEditorSubmit = {
      attachments: entry.attachments,
      restoreDraft: restore,
      restoreFailedSend: restore,
      ...(entry.action === "message" && queueMode ? { queueMode } : {}),
    };
    dispatching = entry;
    try {
      await (entry.action === "message"
        ? context.sendMessage(entry.text, input)
        : context.runCommand(entry.text, input));
    } finally {
      if (dispatching === entry) {
        dispatching = undefined;
      }
    }
  };

  const schedule = () => {
    if (scheduled || !nextReady()) {
      return;
    }
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!nextReady()) {
        return;
      }
      const entry = queue.shift(currentScope());
      if (!entry) {
        return;
      }
      refresh();
      void dispatch(entry)
        .catch((error: unknown) => context.onError(entry.action, error))
        .finally(schedule);
    });
  };

  const add = (entry: TuiQueuedEntry) => {
    queue.enqueue(entry);
    queue.setPaused(entry, false);
    refresh();
    schedule();
  };

  return {
    schedule,
    refresh,
    count: () => queue.count(),
    takeAll: () => queue.takeAll(),
    migrateSession: (from: TuiQueuedSessionScope, to: TuiQueuedSessionScope) =>
      queue.migrateSession(from, to),
    directQueueMode: (): QueueMode | undefined =>
      state.activeChatRunId ? policy().queueMode : undefined,

    submit({ action, value, raw }: { action: TuiSubmitAction; value: string; raw: string }) {
      const waiting = hasQueued();
      if ((!isTurnBusy() && !waiting) || !context.canDispatch()) {
        return false;
      }
      if (action === "local shell") {
        const entry: TuiQueuedEntry = {
          action,
          raw,
          text: raw,
          attachments: [],
          awaitingConsent: true,
          ...currentScope(),
        };
        add(entry);
        void context
          .allowLocalShell()
          .then(
            (allowed) => {
              if (allowed) {
                entry.awaitingConsent = false;
              } else {
                queue.remove(entry);
              }
            },
            (error: unknown) => {
              queue.remove(entry);
              context.onError(action, error);
            },
          )
          .finally(() => {
            refresh();
            schedule();
          });
        return true;
      }
      if (action === "command") {
        if (!context.shouldQueueCommand(value)) {
          return false;
        }
      } else if (
        isAbortRequestText(value) ||
        isTuiBtwCommand(value) ||
        (!holdDraft && context.awaitsAnswer()) ||
        (state.activeChatRunId &&
          !hasPendingSubmit(state) &&
          !isDispatching() &&
          !waiting &&
          !holdDraft &&
          !policy().holdLocally)
      ) {
        return false;
      }
      add({
        action,
        raw,
        text: value,
        attachments: context.takeAttachments(action === "command" ? value : undefined),
        ...currentScope(),
      });
      return true;
    },

    submitForSendNow(submit: () => void): boolean {
      const before = queue.list(currentScope()).length;
      holdDraft = true;
      try {
        submit();
      } finally {
        holdDraft = false;
      }
      return queue.list(currentScope()).length > before;
    },

    sendNow(): boolean {
      const scope = currentScope();
      if (!hasQueued()) {
        return false;
      }
      queue.setPaused(scope, false);
      runningShell = undefined;
      refresh();
      if (!isTurnBusy()) {
        schedule();
      } else if (!isSameTuiQueueScope(interrupting, scope) && context.canDispatch()) {
        interrupting = scope;
        void context
          .abortTurn()
          .catch((error: unknown) => context.onError("message", error))
          .finally(() => {
            if (interrupting === scope) {
              interrupting = undefined;
            }
            schedule();
          });
      }
      return true;
    },

    recall(draft: string, attachmentRoom: number, intent?: "message") {
      const recalled = queue.recallForEditor(currentScope(), draft, attachmentRoom, intent);
      if (recalled) {
        refresh();
      }
      return recalled;
    },

    pause(scope: TuiQueuedSessionScope = currentScope()) {
      queue.setPaused(scope, true);
      refresh();
    },

    clear() {
      queue.clear(currentScope());
      refresh();
    },
  };
}
