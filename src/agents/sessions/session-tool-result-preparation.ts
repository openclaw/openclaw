import { copyInternalToolResultState } from "../../../packages/agent-core/src/internal-hooks.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { createSessionManagerRuntimeRegistry } from "../agent-hooks/session-manager-runtime-registry.js";
import type { AgentEvent } from "../runtime/index.js";
import type { SessionManager } from "./session-manager.js";
import type { PrivateTempFileOptions } from "./tools/private-temp-file.js";

type BoundableToolResult = { content: unknown[]; details?: unknown };
type ToolResultPreparation = {
  bound: <T extends BoundableToolResult>(result: T, spill?: PrivateTempFileOptions) => Promise<T>;
  /** Where the current run's reader can open a full output; set per attempt. */
  spill?: PrivateTempFileOptions;
};
const preparers = createSessionManagerRuntimeRegistry<ToolResultPreparation>();

/** Bind the guard's size bound without extending the public SessionManager contract. */
export function setSessionToolResultPreparer(
  sessionManager: SessionManager,
  preparation: ToolResultPreparation,
): void {
  preparers.set(sessionManager, preparation);
}

/** Full outputs of this session's results go where the current run's reader can open them. */
export function setSessionToolResultSpill(
  sessionManager: SessionManager,
  spill: PrivateTempFileOptions,
): void {
  const preparation = preparers.get(sessionManager);
  if (preparation) {
    preparation.spill = spill;
  }
}

/** Bounds a result with the guard's budget; unguarded managers keep it as is. */
export function boundSessionToolResult<T extends BoundableToolResult>(
  sessionManager: SessionManager,
  result: T,
): Promise<T> {
  const preparation = preparers.get(sessionManager);
  return preparation?.bound(result, preparation.spill) ?? Promise.resolve(result);
}

/**
 * Every tool result of the run reaches the session as `message_end`: executed results, failures
 * before execution, hook errors and hook replacements. Bound the final message there, so the
 * model and the transcript get the same bounded bytes. Other events have nothing to prepare.
 */
export function createSessionToolResultPreparer(
  sessionManager: SessionManager,
  event: AgentEvent,
): (() => Promise<boolean>) | undefined {
  if (event.type !== "message_end" || event.message.role !== "toolResult") {
    return undefined;
  }
  return async () => {
    if (event.message.role !== "toolResult") {
      return false;
    }
    const message = event.message;
    const bounded = await boundSessionToolResult(sessionManager, message);
    if (bounded === message) {
      return false;
    }
    if (Object.isFrozen(message)) {
      event.message = copyInternalToolResultState(message, freezeJsonSnapshot(bounded));
    } else {
      message.content = bounded.content;
      message.details = bounded.details;
    }
    return true;
  };
}
