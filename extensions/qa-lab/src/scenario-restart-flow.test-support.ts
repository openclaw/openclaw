import assert from "node:assert/strict";
import { createQaBusState } from "./bus-state.js";
import { createQaChannelTransport } from "./qa-channel-transport.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";
import { startAgentRun } from "./suite-runtime-agent-process.js";

type RestartFlowFault = "none" | "duplicate resume" | "duplicate delivery";

/** Exercises the loaded orchestration, not Gateway shutdown or resume admission. */
export function createRestartFlowFixture(fault: RestartFlowFault = "none") {
  const state = createQaBusState();
  const events: string[] = [];
  const restartOrigins: unknown[] = [];
  const sessionKey = "agent:qa:restart-flow";
  let restarts = 0;
  let conversationId = "";
  const delivery = () =>
    state.addOutboundMessage({
      accountId: "default",
      to: `dm:${conversationId}`,
      text: "RESTART-CODE-MODE-WAIT-OK",
    });
  const run = () =>
    runLoadedScenarioFlow("gateway-restart-inflight-run", {
      state,
      onWaitForOutboundMessage: () => {
        events.push("delivery");
        delivery();
        if (fault === "duplicate delivery") {
          delivery();
        }
      },
      api: {
        startAgentRun,
        env: {
          cfg: { session: {} },
          transport: createQaChannelTransport(state),
          gateway: {
            call: async (
              method: string,
              params: { originatingTo: string; originatingChannel: string; deliver: boolean },
            ) => {
              assert.equal(method, "chat.send");
              assert.equal(params.deliver, true);
              assert.equal(params.originatingChannel, "qa-channel");
              assert.ok(params.originatingTo.startsWith("dm:"));
              conversationId = params.originatingTo.slice(3);
              events.push(method);
              return { runId: "qa-request" };
            },
          },
        },
        transport: {
          accountId: "default",
          waitForNoOutbound: async (options: { quietMs: number; sinceIndex: number }) => {
            events.push(`quiet:${options.quietMs}:${options.sinceIndex}`);
          },
        },
        buildAgentSessionKey: () => sessionKey,
        markGatewayLogCursor: () => 0,
        assertNoGatewayLogSentinels: () => undefined,
        readSessionTranscriptSummary: async (
          _env: unknown,
          _sessionKey: string,
          options?: { afterEventCursor?: number; pendingCodeModeExecNeedle?: string },
        ) => {
          if (options?.pendingCodeModeExecNeedle) {
            events.push(`pending:${options.pendingCodeModeExecNeedle}`);
            return {
              hasPendingCodeModeWait: true,
              userMessageCount: restarts + 1,
              eventCursor: restarts * 10 + 5,
              probeTextEndLine: 1,
            };
          }
          if (options?.afterEventCursor !== undefined) {
            events.push(`resume:${restarts}`);
            return {
              userMessageCount: fault === "duplicate resume" ? 2 : 1,
              eventCursor: restarts * 10 + 1,
              probeTextEndLine: restarts * 10 + 1,
            };
          }
          return {
            userMessageCount: restarts + 1,
            assistantToolCallCounts: { exec: 3, wait: 3 },
            lastAssistantStopReason: "stop",
          };
        },
        restartGatewayWithConfigPatch: async (input: {
          patch: { gateway: { controlUi: { allowedOrigins: string[] } } };
        }) => {
          restartOrigins.push(input.patch.gateway.controlUi.allowedOrigins);
          restarts += 1;
          events.push(`restart:${restarts}`);
        },
      },
    });
  return { run, events, restartOrigins };
}
