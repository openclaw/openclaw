import { generateUUID } from "@openclaw/normalization-core/uuid";
import { createMemo, createSignal, onCleanup } from "solid-js";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { chatFailureRunId } from "../run-lifecycle.ts";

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
  presented: () => boolean,
  connection: () => unknown,
  register: (armId: string, signal: AbortSignal) => Promise<() => void>,
  onError: (error: unknown) => void,
) {
  const readLifetime = () => {
    const props = read();
    if (!props) {
      return [];
    }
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
        armId: string;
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
  const cancel = (armId?: string) => {
    if (armId !== undefined && armed()?.armId !== armId) {
      return;
    }
    timeout.cancel();
    setArmed(undefined);
  };
  const registration = createMemo(() => {
    const scheduled = armed();
    if (!scheduled) {
      return () => false;
    }
    const controller = new AbortController();
    let release: (() => void) | undefined;
    const dispose = () => {
      controller.abort();
      const stop = release;
      release = undefined;
      stop?.();
    };
    onCleanup(dispose);
    const ready = register(scheduled.armId, controller.signal).then(
      (stop) => {
        release = stop;
        if (controller.signal.aborted) {
          dispose();
          return false;
        }
        return true;
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          cancel(scheduled.armId);
          onError(error);
        }
        return false;
      },
    );
    return createMemo(() => ready, { loadingValue: false });
  });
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
      return scheduled && registration()()
        ? Math.min(2_147_483_647, Math.max(0, scheduled.resetAt - Date.now()))
        : undefined;
    },
  );
  const schedule = (runId: string, resetAt: number, retry: () => void) => {
    const props = read();
    if (
      props &&
      presented() &&
      props.ownsComposer === true &&
      props.connected &&
      !props.runActive &&
      !props.sending &&
      !props.modelSwitching &&
      chatFailureRunId(props.runError, props.selectedSession) === runId &&
      resetAt > Date.now()
    ) {
      setArmed({ armId: generateUUID(), runId, resetAt, lifetime: readLifetime(), retry });
    }
  };
  const timer = createMemo(() => ({
    runId: armed()?.runId,
    armId: armed()?.armId,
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
