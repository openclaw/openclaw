import { bindGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import {
  reserveSessionControllerSource,
  retireSessionControllerInput,
  trackSessionControllerSourceWork,
  type SessionControllerInput,
  type SessionControllerSourceAdapter,
} from "../../sessions/session-controller.mailbox.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveChatAbortStopReason } from "../chat-abort.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import type { AgentTurnContext } from "./types.js";

export function createAgentTurnPreparationSource(params: {
  runId: string;
  context: AgentTurnContext;
  controllerInput?: SessionControllerInput;
  requester: SessionControllerSourceAdapter["requester"];
  assertAdmissionCurrent?: () => void;
  onCancelled: (target: { agentId?: string; sessionKey?: string; stopReason: string }) => void;
}) {
  const work = createDeferredCore();
  const preparation: { agentId?: string } = {};
  let input = params.controllerInput;
  let requestedSessionKey: string | undefined;
  let retained = false;
  let transferred = false;
  const publishCancellation = () => {
    if (input) {
      const target = input.target;
      const stopReason = resolveChatAbortStopReason(input.abortSignal);
      const sessionKey =
        stopReason === "rpc" &&
        requestedSessionKey &&
        (!target || target.aliases.includes(requestedSessionKey))
          ? requestedSessionKey
          : (target?.sessionKey ?? requestedSessionKey);
      params.onCancelled({
        agentId: target?.agentId ?? preparation.agentId,
        sessionKey,
        stopReason,
      });
    }
  };
  const settle = () => {
    input?.abortSignal.removeEventListener("abort", publishCancellation);
    work.resolve();
  };
  return {
    get input() {
      return input;
    },
    work: work.promise,
    assertCurrent(this: void) {
      input?.abortSignal.throwIfAborted();
    },
    reserve(sessionKey?: string, agentId?: string) {
      requestedSessionKey = sessionKey ?? requestedSessionKey;
      preparation.agentId = agentId ?? preparation.agentId;
      if (!input) {
        const queued = readQueuedChatInputAdmission(params.runId);
        const replay = queued?.recoverQueuedInput && queued;
        input = reserveSessionControllerSource(`agent-request:${params.runId}`, {
          protocolRunId: params.runId,
          sourceTurnId: params.runId,
          policy: { mode: "followup" },
          adapter: {
            preparation: replay ? { replayTarget: replay.target } : preparation,
            initiatingPersonalOperator: replay?.operatorAuthority,
            stopQueuedInput: queued?.stopQueuedInput,
            requester: params.requester,
            authority: { assertCurrent: () => params.assertAdmissionCurrent?.() },
          },
        });
        bindGatewayContextResolver(input, params.context.resolveGatewayContext);
        input.paused = queued?.isInputPaused?.() ?? false;
      }
      if (!retained) {
        retained = true;
        trackSessionControllerSourceWork(input, work.promise);
        input.abortSignal.addEventListener("abort", publishCancellation, { once: true });
        if (input.abortSignal.aborted) {
          publishCancellation();
        }
      }
      input.abortSignal.throwIfAborted();
    },
    settle,
    transfer() {
      transferred = true;
      settle();
    },
    [Symbol.dispose]() {
      if (input && !params.controllerInput && (!transferred || !input.target)) {
        retireSessionControllerInput(input);
      }
      settle();
    },
  };
}
