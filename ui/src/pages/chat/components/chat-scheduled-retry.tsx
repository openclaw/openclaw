import { createMemo, createSignal } from "solid-js";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { chatFailureRunId } from "../run-lifecycle.ts";

export function createChatRetryTimer(
  read: () => Pick<
    ChatProps,
    | "connected"
    | "sessionKey"
    | "currentSessionId"
    | "currentAgentId"
    | "draft"
    | "draftRevision"
    | "ownsComposer"
    | "selectedSession"
    | "runActive"
    | "sending"
    | "runError"
    | "onRetryRun"
    | "onAbort"
  >,
  presented: () => boolean,
  connection: () => unknown,
) {
  const lifetime = createMemo(
    () => {
      const props = read();
      return [
        presented(),
        connection(),
        props.connected,
        props.sessionKey,
        props.currentSessionId,
        props.currentAgentId,
        props.draft,
        props.draftRevision,
        props.ownsComposer,
        props.selectedSession?.sessionModelRevision,
        props.selectedSession?.status,
        props.selectedSession?.abortedLastRun,
        props.runError?.kind,
        props.runActive,
        props.sending,
        chatFailureRunId(props.runError, props.selectedSession),
      ];
    },
    { equals: (previous, next) => previous.every((value, index) => Object.is(value, next[index])) },
  );
  const [armed, setArmed] = createSignal<{ runId: string; resetAt: number } | undefined>(() => {
    lifetime();
    return undefined;
  });
  const cancel = () => setArmed(undefined);
  const retry = (runId: string, resetAt?: number) => {
    cancel();
    read().onRetryRun?.(runId, resetAt);
  };
  createTimeout(
    () => {
      const scheduled = armed();
      if (scheduled) {
        retry(scheduled.runId, scheduled.resetAt);
      }
    },
    () => {
      const scheduled = armed();
      return scheduled ? Math.max(0, scheduled.resetAt - Date.now()) : undefined;
    },
  );
  const schedule = (runId: string, resetAt: number) => {
    const props = read();
    if (
      presented() &&
      props.ownsComposer === true &&
      props.connected &&
      !props.runActive &&
      !props.sending &&
      props.onRetryRun &&
      chatFailureRunId(props.runError, props.selectedSession) === runId &&
      resetAt > Date.now()
    ) {
      setArmed({ runId, resetAt });
    }
  };
  const timer = createMemo(() => ({ runId: armed()?.runId, schedule, cancel }));
  const abort = () => {
    cancel();
    read().onAbort?.();
  };
  return {
    get retryTimer() {
      return timer();
    },
    get onRetryRun() {
      return read().onRetryRun ? retry : undefined;
    },
    get onAbort() {
      return read().onAbort ? abort : undefined;
    },
  };
}
