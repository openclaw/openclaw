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

  it("delivers a notice before the reply without selecting it as the result", () => {
    const notices = [{ text: "Workspace conflict" }];
    const reply = { text: "Report sent." };
    const replied = resolveCronPayloadOutcome({ payloads: [reply], notices });
    expect(replied.deliveryPayloads).toEqual([...notices, reply]);
    expect(replied.outputText).toBe("Report sent.");
    const quiet = resolveCronPayloadOutcome({ payloads: [], notices });
    expect(quiet.deliveryPayloads).toEqual([]);
    expect(quiet.outputText).toBeUndefined();
  });

  it.each([false, true])("delivers a permission denial notice (final text: %s)", (preferFinal) => {
    const reply = { text: '{"count":42}' };
    const notice = setReplyPayloadMetadata(
      { text: "A tool was not permitted." },
      { hostNotice: true, permissionDenialNotice: true },
    );
    const outcome = resolveCronPayloadOutcome({
      payloads: [reply, notice],
      finalAssistantVisibleText: reply.text,
      preferFinalAssistantVisibleText: preferFinal,
    });

    expect(outcome.deliveryPayloads).toEqual([reply, notice]);
    expect(outcome.outputText).toBe(reply.text);
    expect(outcome.summary).toBe(reply.text);
  });

  it("keeps other host notices out of a final-text announcement", () => {
    const reply = { text: "Partial answer" };
    const notice = setReplyPayloadMetadata({ text: "Reply cut off." }, { hostNotice: true });
    const outcome = resolveCronPayloadOutcome({
      payloads: [reply, notice],
      finalAssistantVisibleText: reply.text,
      preferFinalAssistantVisibleText: true,
    });

    expect(outcome.deliveryPayloads).toEqual([reply]);
    expect(outcome.outputText).toBe(reply.text);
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
