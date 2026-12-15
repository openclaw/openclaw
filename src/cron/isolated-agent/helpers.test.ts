import { describe, expect, it } from "vitest";
import { withAgentTerminalPayloadSnapshot } from "../../agents/agent-terminal-snapshot.js";
import { captureAgentTerminalSnapshot } from "../../agents/embedded-agent-runner/run/attempt-terminal-snapshot.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { resolveCronPayloadOutcome } from "./helpers.js";

describe("cron delivery outcomes", () => {
  it("keeps an intentional silent parent silent when it only has a speed notice", () => {
    const notice = {
      text: "Fast isn't available for fixture; using Standard.",
      isFallbackNotice: true,
    };
    const result = resolveCronPayloadOutcome({
      payloads: [notice],
      terminalReplyDisposition: "silent",
    });
    expect(result.deliveryDisposition.kind).toBe("empty");
    expect(result.deliveryPayloads).toEqual([notice]);
    expect(result.synthesizedText).toBeUndefined();
  });
  it.each([false, true])(
    "keeps speed notices with the actual terminal result (failed=%s)",
    (failed) => {
      const notice = {
        text: "Ultrafast and Fast aren't available for fixture; using Standard.",
        isFallbackNotice: true,
      };
      const terminal = failed
        ? { text: "400: Standard tier rejected", isError: true }
        : { text: "Scheduled result" };
      const result = resolveCronPayloadOutcome({
        payloads: [notice, terminal],
        finalAssistantVisibleText: failed ? undefined : terminal.text,
        preferFinalAssistantVisibleText: true,
      });
      expect(result.deliveryPayloads).toEqual([notice, terminal]);
      expect(result.hasFatalErrorPayload).toBe(failed);
      expect(result.outputText).toBe(terminal.text);
    },
  );

  it("does not let a speed notice recover a tool failure", () => {
    const warning = setReplyPayloadMetadata(
      { text: "Tool failed", isError: true },
      {
        nonTerminalToolErrorWarning: true,
        toolErrorWarning: { toolName: "exec" },
      },
    );
    const notice = {
      text: "Fast isn't available for fixture; using Standard.",
      isFallbackNotice: true,
    };
    const result = resolveCronPayloadOutcome({ payloads: [warning, notice] });
    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.deliveryPayloads).toEqual([notice, { text: "Tool failed", isError: true }]);
  });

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
