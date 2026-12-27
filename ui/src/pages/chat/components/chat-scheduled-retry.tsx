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
      props.selectedSession?.abortedLastRun === true,
      props.runError?.kind,
      // Terminal row publication can follow the error; runActive tracks new work.
      props.runActive,
      props.sending,
      chatFailureRunId(props.runError, props.selectedSession),
    ];
  };
  const sameLifetime = (previous: readonly unknown[], next: readonly unknown[]) =>
    previous.length === next.length &&
    previous.every((value, index) => Object.is(value, next[index]));
  const lifetime = createMemo(readLifetime, { equals: sameLifetime });
  const isExpectedResult = (
    scheduled: {
      runId: string;
      lastRunId: string | undefined;
      lastStatus: NonNullable<ReturnType<typeof selectedChatSessionRow>>["status"];
    },
    result: ReturnType<typeof selectedChatSessionRow>,
  ) =>
    (result?.status !== "done" ||
      (Boolean(result.lastRunId) &&
        result.lastRunId !== scheduled.runId &&
        result.lastRunId === scheduled.lastRunId &&
        scheduled.lastStatus === "done")) &&
    (!result?.lastRunId ||
      result.lastRunId === scheduled.runId ||
      result.lastRunId === scheduled.lastRunId);
  const [armed, setArmed] = createSignal<
    | {
        runId: string;
        resetAt: number;
        lifetime: readonly unknown[];
        lastRunId: string | undefined;
        lastStatus: NonNullable<ReturnType<typeof selectedChatSessionRow>>["status"];
        retry: () => void;
      }
    | undefined
  >((previous) => {
    const currentLifetime = lifetime();
    const result = read()?.selectedSession;
    if (
      !previous ||
      !sameLifetime(previous.lifetime, currentLifetime) ||
      !isExpectedResult(previous, result)
    ) {
      return undefined;
    }
    // Accept this failure's late row without forgetting which result was observed.
    return previous.lastRunId === result?.lastRunId && previous.lastStatus === result?.status
      ? previous
      : { ...previous, lastRunId: result?.lastRunId, lastStatus: result?.status };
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
      if (
        !sameLifetime(scheduled.lifetime, readLifetime()) ||
        !isExpectedResult(scheduled, read()?.selectedSession)
      ) {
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
      isExpectedResult(
        {
          runId,
          lastRunId: props.selectedSession?.lastRunId,
          lastStatus: props.selectedSession?.status,
        },
        props.selectedSession,
      ) &&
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
          setArmed({
            runId,
            resetAt,
            lifetime: snapshot,
            lastRunId: props.selectedSession?.lastRunId,
            lastStatus: props.selectedSession?.status,
            retry,
          });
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
