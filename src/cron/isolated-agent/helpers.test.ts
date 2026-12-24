import { describe, expect, it } from "vitest";
import { withAgentTerminalPayloadSnapshot } from "../../agents/agent-terminal-snapshot.js";
import { captureAgentTerminalSnapshot } from "../../agents/embedded-agent-runner/run/attempt-terminal-snapshot.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { resolveCronPayloadOutcome } from "./helpers.js";

describe("cron delivery outcomes", () => {
  it.each(["exec", "node_exec", "gateway_exec", "sandbox_exec"])(
    "uses a recovered final answer instead of a stale %s warning",
    (toolName) => {
      const warning = setReplyPayloadMetadata(
        { text: "Tool failed", isError: true },
        { toolErrorWarning: { toolName } },
      );
      const recovered = resolveCronPayloadOutcome({
        payloads: [warning],
        finalAssistantVisibleText: "Recovered scheduled result",
      });
      expect(recovered.deliveryPayloads).toEqual([{ text: "Recovered scheduled result" }]);
      expect(recovered.hasFatalErrorPayload).toBe(false);
      expect(resolveCronPayloadOutcome({ payloads: [warning] }).hasFatalErrorPayload).toBe(true);
      expect(
        resolveCronPayloadOutcome({
          payloads: [warning],
          finalAssistantVisibleText: "Earlier partial result",
          failureSignal: { fatalForCron: true, message: "Execution denied" },
        }).hasFatalErrorPayload,
      ).toBe(true);
    },
  );

  it.each(["NO_REPLY", "no_r", "NO_R"])("keeps prepared literal %s visible", (text) => {
    const payloads = [{ text }, { text: "Scheduled result" }];
    const outcome = resolveCronPayloadOutcome({ payloads });
    expect(outcome.deliveryDisposition).toEqual({ kind: "visible" });
    expect(outcome.deliveryPayloads).toEqual(payloads);
    expect(resolveCronPayloadOutcome({ payloads: [{ text }] }).deliveryDisposition).toEqual({
      kind: "visible",
    });
  });

  it("reports the reply or failure ahead of a trailing workspace conflict notice", () => {
    const notice = setReplyPayloadMetadata(
      { text: "Workspace conflict" },
      { hostNotice: true, workspaceConflictNotice: true },
    );
    const reply = { text: "Scheduled result" };
    const completed = resolveCronPayloadOutcome({ payloads: [reply, notice] });
    expect(completed.summary).toBe("Scheduled result");
    expect(completed.outputText).toBe("Scheduled result");
    expect(completed.deliveryPayloads).toEqual([reply, notice]);

    const failed = resolveCronPayloadOutcome({
      payloads: [{ text: "Scheduled job failed", isError: true }, notice],
    });
    expect(failed.hasFatalErrorPayload).toBe(true);
    expect(failed.outputText).toBe("Scheduled job failed");

    const warning = setReplyPayloadMetadata(
      { text: "Step failed", isError: true },
      { nonTerminalToolErrorWarning: true },
    );
    const recovered = resolveCronPayloadOutcome({
      payloads: [warning, notice],
      finalAssistantVisibleText: "Scheduled result",
    });
    expect(recovered.deliveryPayloads).toEqual([warning, notice]);
    expect(resolveCronPayloadOutcome({ payloads: [notice] }).deliveryPayloads).toEqual([notice]);
  });

  it("keeps media visible even when its text is a silent acknowledgement", () => {
    const payload = { text: "NO_REPLY", mediaUrl: "https://example.com/update.png" };
    const outcome = resolveCronPayloadOutcome({ payloads: [payload] });

    expect(outcome.deliveryDisposition).toEqual({ kind: "visible" });
    expect(outcome.deliveryPayloads).toEqual([payload]);
  });
});

describe("selected native failure payload", () => {
  it("never lends a prior payload observation to an unowned replacement or recovered answer", () => {
    const snapshot = captureAgentTerminalSnapshot({
      terminalMessage: undefined,
      reachedPromptBoundary: true,
      success: false,
      hasHookError: true,
    });
    const owned = withAgentTerminalPayloadSnapshot(
      { text: "Native incomplete turn", isError: true },
      snapshot,
    );
    expect(resolveCronPayloadOutcome({ payloads: [owned] }).agentTerminal).toBe(snapshot);
    expect(
      resolveCronPayloadOutcome({ payloads: [owned, { text: "Replacement error", isError: true }] })
        .agentTerminal,
    ).toBeUndefined();
    expect(
      resolveCronPayloadOutcome({ payloads: [owned, { text: "Recovered answer" }] }).agentTerminal,
    ).toBeUndefined();
  });
});
