import { createMemo, createSignal, onSettled } from "solid-js";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import type { ChatPageHost } from "../chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "../chat-state-route.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { chatFailureRunId, hasDirectSessionRun } from "../run-lifecycle.ts";

export function createChatPaneRetryTimer(
  state: ChatPageHost | undefined,
  readState: () => ChatPageHost | undefined,
  readComposer: () => {
    draft: string;
    draftRevision: number;
    ownsComposer: boolean;
    addingCollaborator: boolean;
  },
  connection: () => unknown,
) {
  const timer = createChatRetryTimer(() => {
    const current = readState();
    if (!current) {
      return undefined;
    }
    const { draft, draftRevision, ownsComposer, addingCollaborator } = readComposer();
    return {
      connected: current.connected,
      sessionKey: current.sessionKey,
      currentSessionId: current.currentSessionId,
      currentAgentId: resolveChatAgentId(current),
      draft,
      draftRevision,
      ownsComposer,
      modelSwitching: Boolean(current.chatModelSwitchPromises[current.sessionKey]),
      selectedSession: selectedChatSessionRow(current),
      runActive: hasDirectSessionRun(current),
      sending: current.chatSending || addingCollaborator,
      runError: current.chatRunError,
    };
  }, connection);
  onSettled(() => {
    if (!state) {
      return undefined;
    }
    state.cancelScheduledRetry = timer.cancel;
    return () => {
      state.cancelScheduledRetry = undefined;
    };
  });
  return timer;
}

export function createChatRetryTimer(
  read: () =>
    | (Pick<
        ChatProps,
        | "connected"
        | "sessionKey"
        | "currentSessionId"
        | "currentAgentId"
        | "draft"
        | "ownsComposer"
        | "modelSwitching"
        | "selectedSession"
        | "runActive"
        | "sending"
        | "runError"
      > & { draftRevision: number })
    | undefined,
  connection: () => unknown,
) {
  const readLifetime = () => {
    const props = read();
    if (!props) {
      return [];
    }
    return [
      connection(),
      props.connected,
      props.sessionKey,
      props.currentSessionId,
      props.currentAgentId,
      props.draft,
      props.draftRevision,
      props.ownsComposer,
      props.modelSwitching,
      props.selectedSession?.sessionModelRevision,
      props.selectedSession?.modelProvider,
      props.selectedSession?.model,
      props.selectedSession?.status,
      props.selectedSession?.abortedLastRun,
      props.runError?.kind,
      props.runActive,
      props.sending,
      chatFailureRunId(props.runError, props.selectedSession),
    ];
  };
  const sameLifetime = (previous: readonly unknown[], next: readonly unknown[]) =>
    previous.length === next.length &&
    previous.every((value, index) => Object.is(value, next[index]));
  const lifetime = createMemo(readLifetime, { equals: sameLifetime });
  const [armed, setArmed] = createSignal<
    | {
        runId: string;
        resetAt: number;
        lifetime: readonly unknown[];
        retry: () => void;
      }
    | undefined
  >(() => {
    lifetime();
    return undefined;
  });
  const cancel = () => {
    timeout.cancel();
    setArmed(undefined);
  };
  const timeout = createTimeout(
    () => {
      const scheduled = armed();
      if (!scheduled) {
        return;
      }
      if (!sameLifetime(scheduled.lifetime, readLifetime())) {
        cancel();
        return;
      }
      const remaining = scheduled.resetAt - Date.now();
      if (remaining > 0) {
        timeout.schedule(Math.min(remaining, 2_147_483_647));
      } else {
        cancel();
        scheduled.retry();
      }
    },
    () => {
      const scheduled = armed();
      return scheduled
        ? Math.min(2_147_483_647, Math.max(0, scheduled.resetAt - Date.now()))
        : undefined;
    },
  );
  const schedule = (runId: string, resetAt: number, retry: () => void) => {
    const props = read();
    if (
      props &&
      props.ownsComposer === true &&
      props.connected &&
      !props.runActive &&
      !props.sending &&
      !props.modelSwitching &&
      chatFailureRunId(props.runError, props.selectedSession) === runId &&
      resetAt > Date.now()
    ) {
      setArmed({ runId, resetAt, lifetime: readLifetime(), retry });
    }
  };
  const timer = createMemo(() => ({
    runId: armed()?.runId,
    schedule,
    cancel,
  }));
  return {
    cancel,
    get retryTimer() {
      return timer();
    },
  };
}
