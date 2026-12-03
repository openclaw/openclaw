import { beforeEach, describe, expect, it } from "vitest";
import { buildEmbeddedRunPayloads } from "../../agents/embedded-agent-runner/run/payloads.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import {
  sanitizeAssistantVisibleText,
  stripAssistantInternalScaffolding,
} from "../../shared/text/assistant-visible-text.js";
import type { ReplyPayload } from "../types.js";
import { buildReplyPayloads } from "./agent-runner-payloads.js";
import { normalizeReplyPayload } from "./normalize-reply.js";

function buildTestReplyPayloads({
  payloads,
  downgradeOperatorFailureCopy,
}: {
  payloads: ReplyPayload[];
  downgradeOperatorFailureCopy?: boolean;
}) {
  return buildReplyPayloads({
    blockStreamingEnabled: false,
    blockReplyPipeline: null,
    replyToMode: "off",
    downgradeOperatorFailureCopy,
    payloads,
  });
}

describe("tool failure reply delivery", () => {
  beforeEach(() => resetPluginRuntimeStateForTest());

  it("honors a completed silent answer after an exec failure", async () => {
    const payloads = buildEmbeddedRunPayloads({
      assistantTexts: ["NO_REPLY"],
      lastAssistant: undefined,
      lastToolError: { toolName: "exec", error: "Command not found", mutatingAction: true },
      sessionKey: "agent:main:warning",
    });
    const { replyPayloads } = await buildTestReplyPayloads({ payloads });

    expect(replyPayloads).toEqual([]);
  });

  it("delivers the real exec failure warning when the agent produced no answer", async () => {
    const payloads = buildEmbeddedRunPayloads({
      assistantTexts: [],
      lastAssistant: undefined,
      lastToolError: { toolName: "exec", error: "Command not found" },
      sessionKey: "agent:main:warning",
    });
    const { replyPayloads } = await buildTestReplyPayloads({ payloads });
    const delivered = replyPayloads
      .map((payload) => normalizeReplyPayload(payload))
      .filter(Boolean);

    expect(delivered).toEqual([
      expect.objectContaining({
        text: "⚠️ Exec failed",
        isError: true,
      }),
    ]);
    // Both channel text cleanup and Control UI display must retain the warning.
    expect(sanitizeAssistantVisibleText(delivered[0]?.text ?? "")).toBe(delivered[0]?.text);
    expect(stripAssistantInternalScaffolding(delivered[0]?.text ?? "")).toBe(delivered[0]?.text);
    expect(
      normalizeReplyPayload({
        text: "⚠️ 🛠️ Exec failed",
        isError: true,
      }),
    ).toBeNull();
  });
});

describe("non-operator failure copy downgrade", () => {
  const authFailureText =
    "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.";

  it.each([
    {
      name: "error payload with operator CLI copy is downgraded",
      payload: { text: authFailureText, isError: true },
      downgradeOperatorFailureCopy: true,
      expected: "Couldn't sign in to the AI service.",
    },
    {
      name: "non-error payload keeps its text",
      payload: { text: authFailureText },
      downgradeOperatorFailureCopy: true,
      expected: authFailureText,
    },
    {
      name: "error payload without the flag keeps operator copy",
      payload: { text: authFailureText, isError: true },
      downgradeOperatorFailureCopy: undefined,
      expected: authFailureText,
    },
    {
      name: "rewritten socket failure copy is downgraded after the rewrite",
      payload: { text: "fetch failed: socket connection was closed unexpectedly", isError: true },
      downgradeOperatorFailureCopy: true,
      expected:
        "⚠️ Lost the connection to the AI service. Check the conversation before trying again.",
    },
  ])("$name", async ({ payload, downgradeOperatorFailureCopy, expected }) => {
    const { replyPayloads } = await buildTestReplyPayloads({
      payloads: [payload],
      downgradeOperatorFailureCopy,
    });
    expect(replyPayloads).toEqual([expect.objectContaining({ text: expected })]);
  });
});
