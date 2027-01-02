//
import { describe, expect, it } from "vitest";
import { filterMessagingToolReplyPayload } from "../../auto-reply/reply/reply-payloads-dedupe.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { MAX_SETTLED_MESSAGING_EVIDENCE_CHARS } from "./execute-event-retention.js";
import { createCliEventHandlers } from "./execute-events.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import type { PreparedCliRunContext } from "./types.js";

const SEND_CHARS = 2 * 1024 * 1024;
const SENDS = 5;
const sendBody = (index: number): string => `${index}:${"x".repeat(SEND_CHARS)}`;

function settleSequentialSends(lastBody?: string, settleTogether = false) {
  const context = buildPreparedCliRunContext({
    runId: "settled-evidence-dedupe",
    sessionKey: "agent:main:slack:channel:c1",
  });
  const toolTracking = createCliToolTracking(context as PreparedCliRunContext);
  const handlers = createCliEventHandlers({
    context: context as PreparedCliRunContext,
    toolTracking,
    getRunState: () => ({ failed: false, error: undefined }),
  });
  const settle = (index: number) => {
    handlers.emitParsedToolResult({
      toolCallId: `send-${index}`,
      name: "mcp__openclaw__message",
      isError: false,
      result: {
        details: {
          messageDelivery: {
            status: "settled",
            partialDelivery: false,
            createdThreadIds: [],
            sourceReplyDelivered: true,
          },
        },
      },
    });
  };
  for (let index = 0; index < SENDS; index += 1) {
    handlers.emitParsedToolUseStart({
      toolCallId: `send-${index}`,
      name: "mcp__openclaw__message",
      kind: "mcp_tool_use",
      args: {
        action: "send",
        channel: "slack",
        target: "c1",
        content: index === SENDS - 1 && lastBody !== undefined ? lastBody : sendBody(index),
      },
    });
    if (!settleTogether) {
      settle(index);
    }
  }
  if (settleTogether) {
    for (let index = 0; index < SENDS; index += 1) {
      settle(index);
    }
  }
  return toolTracking.withExecutionEvidence({ text: "" });
}

describe("settled CLI delivery evidence at the reply-dedupe boundary", () => {
  it.each([false, true])("suppresses dropped bodies (settle together=%s)", (settleTogether) => {
    expect(SEND_CHARS * SENDS).toBeGreaterThan(MAX_SETTLED_MESSAGING_EVIDENCE_CHARS);
    const evidence = settleSequentialSends(undefined, settleTogether);
    const repeated = sendBody(SENDS - 1);
    expect(evidence.messagingToolSentTexts).not.toContain(repeated);
    const targets = evidence.messagingToolSentTargets ?? [];
    expect(targets.filter((target) => target.text === repeated)).toHaveLength(0);

    const filter = (sentTargets: typeof targets) =>
      filterMessagingToolReplyPayload({
        payload: { text: repeated },
        messageProvider: "slack",
        originatingTo: "channel:c1",
        messagingToolSentTargets: sentTargets,
        sentTexts: evidence.messagingToolSentTexts ?? [],
      });

    expect(filter(targets).length).toBe(0);
    const withoutDigests = targets.map(({ textComparisonDigest: _dropped, ...rest }) => rest);
    expect(filter(withoutDigests)).toHaveLength(1);
  });

  it("does not normalize a dropped body's case or emoji into a false duplicate", () => {
    const body = `Approved ✅ ${"x".repeat(SEND_CHARS)}`;
    const evidence = settleSequentialSends(body);
    expect(evidence.messagingToolSentTexts).not.toContain(body);
    const targets = evidence.messagingToolSentTargets ?? [];
    expect(targets.some((target) => target.textComparisonDigest)).toBe(true);
    const filter = (text: string) =>
      filterMessagingToolReplyPayload({
        payload: { text },
        messageProvider: "slack",
        originatingTo: "channel:c1",
        messagingToolSentTargets: targets,
        sentTexts: evidence.messagingToolSentTexts ?? [],
      });
    expect(filter(` ${body} `)).toEqual([]);
    expect(filter(body.replace("Approved ✅", "approved ❌"))).toHaveLength(1);
  });

  it("still delivers a different reply on the same route", () => {
    const evidence = settleSequentialSends();
    const payloads = filterMessagingToolReplyPayload({
      payload: { text: "a genuinely different answer" },
      messageProvider: "slack",
      originatingTo: "channel:c1",
      messagingToolSentTargets: evidence.messagingToolSentTargets ?? [],
      sentTexts: evidence.messagingToolSentTexts ?? [],
    });
    expect(payloads).toHaveLength(1);
  });
});
