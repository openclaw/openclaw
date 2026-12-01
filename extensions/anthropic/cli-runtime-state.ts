import type { PassThrough } from "node:stream";
import type {
  CliBackendExecuteContext,
  CliBackendLiveSessionCapability,
  CliBackendLiveSessionHandle,
  CliBackendMessageInjection,
} from "openclaw/plugin-sdk/cli-backend";
import type { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { createClaudeCliTransport } from "./cli-transport.js";
import type { createClaudeCliUserInputAuthorizer } from "./cli-user-input.js";

/** Host-internal, like the forwarded auth credential and not part of the plugin SDK. */
export type ClaudeCliExecuteContext = CliBackendExecuteContext & {
  prepareCredentialUse?: () => Promise<void>;
};
export type InjectedInputOptions = Parameters<CliBackendMessageInjection["queueMessage"]>[2];

export type ClaudeCliTurn = {
  context: ClaudeCliExecuteContext;
  controller: AbortController;
  userInput: ReturnType<typeof createClaudeCliUserInputAuthorizer>;
  events: PassThrough;
  inputUuid: string;
  /** Replayed user text is never a task receipt, even after its input lifecycle ends. */
  submittedInputUuids: Set<string>;
  inputStarted: boolean;
  promptSubmitted: boolean;
  /** Hook reruns carry no input UUID and may rewrite text; retain their native input owner. */
  promptInputUuid: string;
  sawTerminalResult: boolean;
  interrupted: boolean;
  foregroundTaskIds: Set<string>;
  foregroundBashToolUseIds: Set<string>;
  pendingBackgroundTaskIds: Set<string>;
  taskNotifications: Map<string, "queued" | "replayed">;
  /** Same-turn inputs written to native, keyed by UUID until their lifecycle completes. */
  injectedInputs: Map<
    string,
    {
      text: string;
      promptContext?: CliBackendExecuteContext["promptContext"];
      started: ReturnType<typeof createDeferred<void>>;
      consumed?: true;
      onConsumed?: NonNullable<InjectedInputOptions>["onConsumed"];
    }
  >;
  /**
   * A successful result withheld until every injected input has completed. It is
   * released as terminal on completion, or as interim when native opens another
   * turn for the input first.
   */
  heldResult?: Record<string, unknown>;
  error?: Error;
};
export type ClaudeCliSession = {
  handle: CliBackendLiveSessionHandle;
  capability?: CliBackendLiveSessionCapability;
  transport?: Awaited<ReturnType<typeof createClaudeCliTransport>>;
  transportStartup?: ReturnType<typeof createClaudeCliTransport>;
  currentTurn?: ClaudeCliTurn;
  idleTimer?: ReturnType<typeof setTimeout>;
  hasInputLifecycle: boolean;
  nativeSessionId?: string;
  closed: boolean;
  // Tasks outlive inputs; false marks subagent work with no parent-stream query.
  taskOwners: Map<string, string | false>;
  // Native notification results identify task runs rather than task IDs.
  taskRuns: Map<string, string>;
  // Running Agent/Workflow tasks and subagent-owned work, with their launching task.
  runningDescendants: Map<string, string | undefined>;
};
export function activeTurn(session: ClaudeCliSession): ClaudeCliTurn | undefined {
  const turn = session.currentTurn;
  if (
    !turn ||
    turn.interrupted ||
    turn.controller.signal.aborted ||
    turn.context.abortSignal?.aborted
  ) {
    return undefined;
  }
  // A warm child can emit prior-input callbacks while the next admitted input is queued.
  if (session.hasInputLifecycle && !turn.inputStarted) {
    return undefined;
  }
  try {
    turn.context.assertCurrent?.();
    return turn;
  } catch {
    return undefined;
  }
}
