import { assert, expect, it, vi } from "vitest";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { useBundledProviderPolicyArtifactsForTest } from "../../plugin-sdk/test-helpers/provider-policy-artifacts.test-support.js";
import { setupExecutionSuite } from "./agent-runner-execution-suite.test-support.js";

useBundledProviderPolicyArtifactsForTest(["openai", "anthropic"]);
const { state, runTurn, runRawTurn, terminalEvents } = await setupExecutionSuite();

it.each([false, true])(
  "keeps the missing model reason and any existing provider details (observed=%s)",
  async (observed) => {
    const details = { provider: "anthropic", model: "claude", httpStatus: 404 };
    const outcome = await import("./agent-runner-execution-outcome.js");
    using suppress = vi.spyOn(outcome, "suppressPendingExecFailureNotice").mockReturnValue(true);
    const reason = "model_not_found";
    const message = "Prompt failed";
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: RunEmbeddedAgentInternalParams) => {
        if (observed) {
          await params.onAgentEvent?.({
            stream: "lifecycle",
            data: {
              phase: "finishing",
              error: message,
              errorObservation: { ...details, failoverReason: reason },
            },
          });
        }
        return { meta: { error: { kind: "incomplete_turn", reason, message } } };
      },
    );
    const { runId } = await runRawTurn();
    expect(suppress).not.toHaveBeenCalled();
    expect(terminalEvents(runId)[0]?.data.suppressErrorNotice).not.toBe(true);
    expect(terminalEvents(runId)[0]?.data.errorObservation).toEqual({
      failoverReason: reason,
      ...(observed ? details : {}),
    });
  },
);

it.each([false, true])(
  "settles the selected attempt through the real candidate and backstop (later failure=%s)",
  async (laterFailure) => {
    const failure = laterFailure ? "recovery persistence failed" : undefined;
    const route = { provider: "anthropic", model: "claude" };
    const selectedReceipt = {
      runId: "recovered-reply",
      sessionId: "session",
      turnId: "recovery",
      requested: route,
      effective: { ...route, responseModel: "claude" },
      successfulToolNames: ["write"],
      assistantTranscriptIdempotencyKey: "selected-recovery",
      rerouted: false,
      terminalDisposition: "visible" as const,
    };
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: RunEmbeddedAgentInternalParams) => {
        selectedReceipt.runId = params.runId;
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: {
            phase: "finishing",
            error: "old capacity error",
            errorObservation: { httpStatus: 503 },
            stopReason: "error",
            assistantTranscriptIdempotencyKey: "superseded-attempt",
          },
        });
        expect(params.onAttemptTerminalReplaced).toEqual(expect.any(Function));
        params.onAttemptTerminalReplaced?.();
        if (failure) {
          await params.onAgentEvent?.({
            stream: "lifecycle",
            data: { phase: "finishing", error: failure },
          });
        }
        return {
          payloads: [{ text: "The write completed." }],
          meta: {
            stopReason: laterFailure ? "error" : "stop",
            terminalReply: { disposition: "visible", text: "The write completed." },
            ...(failure ? { error: { kind: "incomplete_turn", message: failure } } : {}),
            agentMeta: { sessionId: "session", ...route, terminalReceipt: selectedReceipt },
          },
        };
      },
    );
    const result = await runTurn();
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    const terminals = terminalEvents(selectedReceipt.runId);
    expect(terminals).toHaveLength(1);
    const [terminal] = terminals;
    assert.isDefined(terminal);
    expect(terminal.data).toMatchObject({
      phase: laterFailure ? "error" : "end",
      executionSettled: true,
      terminalReceipt: selectedReceipt,
    });
    expect(terminal.data.error).toBe(failure);
    expect(terminal.data).not.toHaveProperty("errorObservation");
    expect(terminal.data.assistantTranscriptIdempotencyKey).not.toBe("superseded-attempt");
    assert(result.kind === "success");
    expect(result.runResult.meta.error?.message).toBe(failure);
  },
);
