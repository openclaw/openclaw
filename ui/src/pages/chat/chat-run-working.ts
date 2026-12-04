import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { isSessionRunVisuallyActive } from "../../lib/session-run-state.ts";
import type { ChatRunStartupStatus } from "./chat-run-startup.ts";
import type { ChatRunUiStatus } from "./run-lifecycle.ts";

export function hasTerminalRunStatus(status: ChatRunUiStatus | null | undefined): boolean {
  return status?.phase === "done" || status?.phase === "interrupted";
}

function isSubmittedChatProgress(item: ChatQueueItem): boolean {
  return (
    !item.pendingRunId &&
    (item.sendState === "submitting" ||
      item.sendState === "sending" ||
      item.sendState === "waiting-model")
  );
}

type ChatRunWorkingProps = {
  runActive?: boolean;
  runStatus?: ChatRunUiStatus | null;
  queue: readonly ChatQueueItem[];
  sessionKey: string;
  startupStatus?: ChatRunStartupStatus | null;
};

function findCurrentSubmittedProgress(props: ChatRunWorkingProps) {
  const { sessionKey, runStatus } = props;
  return props.queue.find(
    (item) =>
      item.sessionKey === sessionKey &&
      isSubmittedChatProgress(item) &&
      (runStatus == null || item.sendRunId !== runStatus.runId),
  );
}

// Shared by the thread, composer, pane activity, and header presentation.
export function isChatRunWorking(
  props: ChatRunWorkingProps,
  hasCurrentSubmittedProgress?: boolean,
): boolean {
  return isSessionRunVisuallyActive(
    (props.runActive === true && !hasTerminalRunStatus(props.runStatus)) ||
      (hasCurrentSubmittedProgress ?? findCurrentSubmittedProgress(props) !== undefined),
    props.startupStatus?.phase,
  );
}

export function readComposerRunProgress(props: ChatRunWorkingProps & { sending: boolean }) {
  const submittedProgress = findCurrentSubmittedProgress(props);
  return {
    submittedProgress,
    sendingForCurrentSession:
      props.sending &&
      (submittedProgress !== undefined || !props.queue.some(isSubmittedChatProgress)),
    runWorking: isChatRunWorking(props, submittedProgress !== undefined),
  };
}
