//
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import {
  MAX_REDUCED_MESSAGING_ARG_CHARS,
  MAX_RETAINED_TOOL_ARG_CHARS,
  MAX_SETTLED_MESSAGING_EVIDENCE_CHARS,
} from "./execute-event-retention.js";
import { createCliEventHandlers } from "./execute-events.js";
import { CLI_MESSAGING_EVIDENCE_MAX_CALLS } from "./execute-messaging.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import type { PreparedCliRunContext } from "./types.js";

type MessagingParams = {
  sourceReplyDeliveryMode?: string;
  messageChannel?: string;
  currentThreadTs?: string;
  config?: OpenClawConfig;
};

function buildRuntime(overrides: MessagingParams = {}) {
  const context = buildPreparedCliRunContext({
    runId: "messaging-retention",
    sessionKey: "agent:main:slack:channel:c1",
  });
  Object.assign(context.params as MessagingParams, overrides);
  const toolTracking = createCliToolTracking(context as PreparedCliRunContext);
  const handlers = createCliEventHandlers({
    context: context as PreparedCliRunContext,
    toolTracking,
    getRunState: () => ({ failed: false, error: undefined }),
  });
  return { context, toolTracking, handlers };
}

function startSend(
  handlers: ReturnType<typeof createCliEventHandlers>,
  toolCallId: string,
  args: Record<string, unknown>,
): void {
  handlers.emitParsedToolUseStart({
    toolCallId,
    name: "mcp__openclaw__message",
    kind: "mcp_tool_use",
    args,
  });
}

function settledSendResult(): unknown {
  return {
    details: {
      messageDelivery: {
        status: "settled",
        partialDelivery: false,
        createdThreadIds: [],
        sourceReplyDelivered: true,
      },
    },
  };
}

function finishSend(handlers: ReturnType<typeof createCliEventHandlers>, toolCallId: string): void {
  handlers.emitParsedToolResult({
    toolCallId,
    name: "mcp__openclaw__message",
    isError: false,
    result: settledSendResult(),
  });
}

const SEND_CHARS = 2 * 1024 * 1024;
const SENDS = 5;

function sendBody(index: number): string {
  return `${index}:${"x".repeat(SEND_CHARS)}`;
}

describe("CLI delivery-evidence retention bounds", () => {
  it("releases the delivery-evidence payload the run's retention refused", () => {
    const { toolTracking, handlers } = buildRuntime();
    for (let index = 0; index < SENDS; index += 1) {
      startSend(handlers, `send-${index}`, {
        action: "send",
        channel: "slack",
        target: "c1",
        content: sendBody(index),
      });
    }
    expect(SEND_CHARS * SENDS).toBeGreaterThan(MAX_RETAINED_TOOL_ARG_CHARS);

    finishSend(handlers, "send-0");
    finishSend(handlers, `send-${SENDS - 1}`);
    const evidence = toolTracking.withExecutionEvidence({ text: "" });
    expect(evidence.messagingToolSentTexts).toContain(sendBody(0));
    expect(evidence.messagingToolSentTexts).not.toContain(sendBody(SENDS - 1));

    const exportedChars = JSON.stringify(evidence).length;
    expect(exportedChars).toBeLessThan(SEND_CHARS * SENDS);
    expect(exportedChars).toBeLessThanOrEqual(MAX_RETAINED_TOOL_ARG_CHARS);
  });

  it("still settles delivery and the source reply for a send past the bound", () => {
    const { toolTracking, handlers } = buildRuntime();
    for (let index = 0; index < SENDS; index += 1) {
      startSend(handlers, `send-${index}`, {
        action: "send",
        channel: "slack",
        target: "c1",
        content: sendBody(index),
      });
    }
    finishSend(handlers, `send-${SENDS - 1}`);
    const evidence = toolTracking.withExecutionEvidence({ text: "" });
    expect(evidence.didSendViaMessagingTool).toBe(true);
    expect(evidence.didDeliverSourceReplyViaMessageTool).toBe(true);
    expect(evidence.sourceReplyDelivered).toBe(true);
    expect(evidence.messagingToolSentTargets?.[0]).toMatchObject({ provider: "slack" });
  });

  it("fails closed when a reduced send is still unresolved at exit", async () => {
    const { toolTracking, handlers } = buildRuntime({
      sourceReplyDeliveryMode: "message_tool_only",
      messageChannel: "slack",
      currentThreadTs: "1700000000.000100",
      config: {} as OpenClawConfig,
    });
    for (let index = 0; index < SENDS; index += 1) {
      startSend(handlers, `send-${index}`, { action: "send", content: sendBody(index) });
    }
    const errors: unknown[] = [];
    await toolTracking.finishDeliveryTracking({
      useManagedClaudeLiveSession: false,
      recordRunError: (error) => errors.push(error),
    });
    expect(
      errors.map((error) => (error instanceof Error ? error.message : String(error))),
    ).toContain("CLI JSONL message tool call remained unresolved after exit");
    expect(toolTracking.withExecutionEvidence({ text: "" }).didSendViaMessagingTool).toBe(true);
  });

  const SMALL_FIELDS = 1_000;
  function smallFields(): Record<string, unknown> {
    return Object.fromEntries(
      Array.from({ length: SMALL_FIELDS }, (_, index) => [`p${index}`, "x"]),
    );
  }
  it.each([
    { order: "before the small fields", finalFirst: true },
    { order: "after the small fields", finalFirst: false },
  ])("keeps a reduced send's final:false $order at the aggregate bound", ({ finalFirst }) => {
    const { toolTracking, handlers } = buildRuntime();
    for (let index = 0; index < SENDS - 1; index += 1) {
      startSend(handlers, `send-${index}`, {
        action: "send",
        channel: "slack",
        target: "c1",
        content: sendBody(index),
      });
    }
    const routing = { action: "send", channel: "slack", target: "c1" };
    const args = finalFirst
      ? { final: false, ...routing, content: sendBody(SENDS - 1), ...smallFields() }
      : { ...routing, content: sendBody(SENDS - 1), ...smallFields(), final: false };
    expect(JSON.stringify(smallFields()).length).toBeGreaterThan(MAX_REDUCED_MESSAGING_ARG_CHARS);
    startSend(handlers, `send-${SENDS - 1}`, args);

    handlers.emitParsedToolResult({
      toolCallId: `send-${SENDS - 1}`,
      name: "mcp__openclaw__message",
      isError: false,
      result: {
        details: {
          ...(settledSendResult() as { details: Record<string, unknown> }).details,
          sourceReplySink: "internal-ui",
          deliveryStatus: "sent",
          sourceReply: { text: "progress update" },
        },
      },
    });
    const evidence = toolTracking.withExecutionEvidence({ text: "" });
    expect(evidence.didDeliverSourceReplyViaMessageTool).toBe(true);
    expect(evidence.messagingToolSentTargets?.[0]?.text).toBeUndefined();
    expect(evidence.messagingToolSourceReplyPayloads).toEqual([
      { text: "progress update", sourceReplyFinal: false },
    ]);
    expect(evidence.messagingToolSentTargets?.[0]).toMatchObject({
      provider: "slack",
      sourceReplyFinal: false,
    });
  });

  const SEQUENTIAL_SENDS = 12;
  it("bounds the evidence of sends that settled one at a time", () => {
    const { toolTracking, handlers } = buildRuntime();
    for (let index = 0; index < SEQUENTIAL_SENDS; index += 1) {
      startSend(handlers, `settled-${index}`, {
        action: "send",
        channel: "slack",
        target: `c${index}`,
        content: sendBody(index),
      });
      finishSend(handlers, `settled-${index}`);
    }
    startSend(handlers, "settled-duplicate", {
      action: "send",
      channel: "slack",
      target: `c${SEQUENTIAL_SENDS - 1}`,
      content: sendBody(SEQUENTIAL_SENDS - 1),
    });
    finishSend(handlers, "settled-duplicate");
    expect(SEND_CHARS * SEQUENTIAL_SENDS).toBeGreaterThan(MAX_SETTLED_MESSAGING_EVIDENCE_CHARS);
    expect(SEQUENTIAL_SENDS + 1).toBeLessThan(CLI_MESSAGING_EVIDENCE_MAX_CALLS);

    const evidence = toolTracking.withExecutionEvidence({ text: "" });
    expect(JSON.stringify(evidence).length).toBeLessThanOrEqual(
      MAX_SETTLED_MESSAGING_EVIDENCE_CHARS + MAX_REDUCED_MESSAGING_ARG_CHARS * SEQUENTIAL_SENDS,
    );
    expect(evidence.didSendViaMessagingTool).toBe(true);
    expect(evidence.messagingToolSentTargets).toHaveLength(SEQUENTIAL_SENDS);
    const texts = evidence.messagingToolSentTexts ?? [];
    expect(new Set(texts).size).toBe(texts.length);
    expect(texts).toContain(sendBody(0));
    expect(texts).not.toContain(sendBody(SEQUENTIAL_SENDS - 1));
    const last = evidence.messagingToolSentTargets?.at(-1);
    expect(last).toMatchObject({ provider: "slack", to: `channel:c${SEQUENTIAL_SENDS - 1}` });
    expect(last?.text).toBeUndefined();
  });

  it("does not touch a send that stays well inside every bound", () => {
    const { toolTracking, handlers } = buildRuntime();
    startSend(handlers, "send-small", {
      action: "send",
      channel: "slack",
      target: "c1",
      content: "hello",
    });
    finishSend(handlers, "send-small");
    const evidence = toolTracking.withExecutionEvidence({ text: "" });
    expect(evidence.didSendViaMessagingTool).toBe(true);
    expect(evidence.messagingToolSentTexts).toEqual(["hello"]);
    expect(evidence.messagingToolSentTargets?.[0]?.text).toBe("hello");
  });
});
