import { createMemo, createSignal, onSettled } from "solid-js";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import type { ChatPageHost } from "../chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "../chat-state-route.ts";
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
  const read = () => {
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
  };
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
      props.selectedSession?.agentRuntime?.id,
      props.selectedSession?.status,
      props.selectedSession?.abortedLastRun === true,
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
    if (state) {
      state.autoRetryRunId = undefined;
    }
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
  const prepare = (runId: string, resetAt: number, retry: () => void, automatic = false) => {
    if (automatic && state?.autoRetryRunId !== runId) {
      return undefined;
    }
    const props = read();
    if (
      props &&
      props.ownsComposer &&
      props.connected &&
      !props.runActive &&
      !props.sending &&
      !props.modelSwitching &&
      chatFailureRunId(props.runError, props.selectedSession) === runId &&
      resetAt > Date.now()
    ) {
      const snapshot = readLifetime();
      const skip = automatic && (props.draft || props.selectedSession?.abortedLastRun);
      return () => {
        if (automatic && state?.autoRetryRunId !== runId) {
          return;
        }
        if (state) {
          state.autoRetryRunId = undefined;
        }
        if (!skip) {
          setArmed({ runId, resetAt, lifetime: snapshot, retry });
        }
      };
    }
    return undefined;
  };
  onSettled(() => {
    if (!state) {
      return undefined;
    }
    state.cancelScheduledRetry = cancel;
    return () => {
      state.cancelScheduledRetry = undefined;
      state.autoRetryRunId = undefined;
    };
  });
  const timer = createMemo(() => ({
    runId: armed()?.runId,
    prepare,
    cancel,
  }));
  return {
    cancel,
    get retryTimer() {
      return timer();
    },
  };
}
