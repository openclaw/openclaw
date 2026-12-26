import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import type { InteractiveReply, MessagePresentation } from "../../../interactive/payload.js";
import { observeReplyDelivery } from "../../reply-completion.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import type { ProcessTerminalDiagnostic, ToolErrorSummary } from "../../tool-error-summary.js";
import {
  buildPayloads,
  expectSinglePayloadText,
  expectSingleToolErrorPayload,
} from "./payloads.test-helpers.js";

function signedText(text: string, id: string, phase?: "final_answer", type = "text") {
  return { type, text, textSignature: JSON.stringify({ v: 1, id, ...(phase ? { phase } : {}) }) };
}

function expectImagePayload(payloads: ReturnType<typeof buildPayloads>) {
  expect(payloads).toMatchObject([
    {
      text: "Attached image",
      mediaUrl: "/tmp/reply-image.png",
      mediaUrls: ["/tmp/reply-image.png"],
    },
  ]);
}

function processError(
  reason: ProcessTerminalDiagnostic["reason"],
  error?: string,
): ToolErrorSummary {
  return {
    toolName: "process",
    error,
    terminalDiagnostic: { kind: "process", sessionId: "wild-lagoon", reason },
  };
}

describe("buildEmbeddedRunPayloads tool-error warnings", () => {
  it.each(["observation-failed", "missing"] as const)(
    "retains delivery custody before selecting current text and media (%s)",
    async (observation) => {
      const errors: unknown[] = [];
      const sourceReplyDeliveryState = await observeReplyDelivery(
        async () => {
          if (observation === "observation-failed") {
            throw new Error("delivery observation unavailable");
          }
          return observation;
        },
        2,
        (error) => errors.push(error),
      );
      expect(errors).toHaveLength(observation === "observation-failed" ? 1 : 0);
      const payloads = buildPayloads({
        assistantTexts: ["Current answer.\nMEDIA:./current.pdf"],
        sourceReplyDeliveryState,
        sourceReplyDeliveryMode: "automatic",
        messagingToolSourceReplyPayloads: [{ text: "Earlier reply.", sourceReplyFinal: true }],
        verboseLevel: "full",
        lastToolError: { toolName: "exec", error: "verification failed" },
      });
      expect(payloads).toEqual([
        expect.objectContaining({ text: "Earlier reply." }),
        ...(observation === "missing"
          ? [expect.objectContaining({ text: "Current answer.", mediaUrl: "./current.pdf" })]
          : []),
      ]);
    },
  );

  it("sanitizes every streamed text while preserving multiple visible answers", () => {
    const payloads = buildPayloads({
      assistantTexts: [
        '<tool_call>{"name":"exec","arguments":{"command":"secret"}}</tool_call>',
        "  </mm:think>First visible answer.  ",
        "\nSecond visible answer.\n",
      ],
    });

    expect(payloads.map((payload) => payload.text)).toStrictEqual([
      "First visible answer.",
      "Second visible answer.",
    ]);
  });

  it("keeps media directives while sanitizing streamed assistant text", () => {
    const payloads = buildPayloads({
      assistantTexts: [
        "<mm:think>private reasoning</mm:think>",
        "</mm:think>MEDIA:/tmp/reply-image.png\nAttached image",
      ],
      assistantMessageIndex: 1,
    });

    expectImagePayload(payloads);
    expect(getReplyPayloadMetadata(payloads[0] as object)).toMatchObject({
      assistantMessageIndex: 1,
      assistantTranscriptMediaUrls: ["/tmp/reply-image.png"],
    });
  });

  it("marks runtime-persisted final replies as transcript owned", () => {
    const payloads = buildPayloads({
      assistantTexts: ["Already persisted."],
      assistantTranscriptOwned: true,
      assistantTranscriptIdempotencyKey: "runtime-owned-assistant",
    });

    expect(payloads).toHaveLength(1);
    expect(getReplyPayloadMetadata(payloads[0] as object)).toMatchObject({
      assistantTranscriptOwned: true,
      assistantTranscriptIdempotencyKey: "runtime-owned-assistant",
    });
  });

  it("does not revive signed unphased text when explicit output_text final-answer text is empty", () => {
    expect(
      buildPayloads({
        lastAssistant: {
          role: "assistant",
          stopReason: "stop",
          content: [
            signedText("MEDIA:/tmp/old.png", "item_old"),
            signedText("   ", "item_final", "final_answer", "output_text"),
          ],
        } as AssistantMessage,
      }),
    ).toEqual([]);
  });

  it("keeps strict reasoning-tag stripping for legacy string fallback text", () => {
    const payloads = buildPayloads({
      lastAssistant: {
        role: "assistant",
        stopReason: "stop",
        content: "Visible prefix <think>private reasoning tail",
      } as unknown as AssistantMessage,
    });

    expectSinglePayloadText(payloads, "Visible prefix");
  });

  it("uses the kept answer instead of pre-tool text for an empty terminal answer", () => {
    const payloads = buildPayloads({
      assistantTexts: ["I will read the file.", "Checking the next file."],
      lastAssistant: makeAgentAssistantMessage({
        api: "ollama",
        provider: "ollama",
        stopReason: "stop",
        content: [],
      }),
      keptAnswer: {
        assistant: makeAgentAssistantMessage({
          content: [{ type: "text", text: "Completed answer." }],
        }),
        messageIndex: 1,
      },
    });
    expect(payloads.map((payload) => payload.text)).toEqual(["Completed answer."]);
  });

  it("selects each sealed and open segment's answer around NO_REPLY", () => {
    const answers = ["First answer.", "NO_REPLY", "Third answer."];
    const messages = answers.map((text) =>
      makeAgentAssistantMessage({ content: [{ type: "text", text }] }),
    );
    const payloads = buildPayloads({
      assistantTexts: answers.flatMap((text) => ["Checking first.", text]),
      answerSegments: messages.slice(0, 2).map((lastAssistant, index) => ({
        textEnd: (index + 1) * 2,
        messageEnd: (index + 1) * 2,
        finalMessageStart: (index + 1) * 2,
        lastAssistant,
      })),
      lastAssistant: messages[2],
      currentAssistant: messages[2],
      assistantMessageIndex: 6,
    });
    expect(payloads.map((payload) => payload.text)).toEqual(["First answer.", "Third answer."]);
    expect(
      payloads.map((payload) => getReplyPayloadMetadata(payload)?.assistantMessageIndex),
    ).toEqual([2, 6]);
    expect(
      payloads.map((payload) => getReplyPayloadMetadata(payload)?.precedingInputAnswer),
    ).toEqual([true, undefined]);
  });

  const note = "Checking the first file.";
  const ran = { toolName: "read", toolCallId: "read-1" };
  it.each([
    { name: "tool succeeded", toolMetas: [ran], earlier: [] },
    { name: "tool interrupted", toolMetas: [{ ...ran, isError: true }], earlier: [] },
    {
      name: "attachment",
      text: `${note}\nMEDIA:/tmp/report.pdf`,
      toolMetas: [ran],
      earlier: [{ text: undefined, mediaUrls: ["/tmp/report.pdf"] }],
    },
    {
      name: "rejected attachment",
      text: `${note}\nMEDIA:http://example.com/a.png`,
      toolMetas: [ran],
      earlier: [{ text: expect.stringMatching(/^(?!.*Checking).*not attached/i) }],
    },
    {
      name: "tool skipped",
      toolMetas: [{ ...ran, isError: true, executionStarted: false as const }],
      earlier: [{ text: note }],
    },
    { name: "tool never ran", toolMetas: [], earlier: [{ text: note }] },
    {
      name: "tool ended the turn",
      toolMetas: [{ ...ran, terminate: true }],
      earlier: [{ text: note }],
    },
    {
      name: "text marked final",
      textSignature: JSON.stringify({ v: 1, id: "item", phase: "final_answer" }),
      toolMetas: [ran],
      earlier: [{ text: note }],
    },
    {
      name: "text in a final envelope",
      text: `<think>Decide.</think><final>${note}</final>`,
      toolMetas: [ran],
      earlier: [{ text: note }],
    },
    { name: "a lone final marker", text: `${note} <final/>`, toolMetas: [ran], earlier: [] },
    { name: "an unclosed final tag", text: `<final>${note}`, toolMetas: [ran], earlier: [] },
    {
      name: "a quoted final tag",
      text: `${note} \`<final>x</final>\``,
      toolMetas: [ran],
      earlier: [],
    },
  ])(
    "keeps only answers and media from a steered tool call ($name)",
    ({ text = note, textSignature, toolMetas, earlier }) => {
      const beforeTool = makeAgentAssistantMessage({
        stopReason: "toolUse",
        content: [
          { type: "text", text, ...(textSignature ? { textSignature } : {}) },
          { type: "toolCall", id: "read-1", name: "read", arguments: {} },
        ],
      });
      const final = makeAgentAssistantMessage({
        content: [{ type: "text", text: "Both files are fine." }],
      });
      const payloads = buildPayloads({
        assistantTexts: [text, "Both files are fine."],
        answerSegments: [
          { textEnd: 1, messageEnd: 1, finalMessageStart: 1, lastAssistant: beforeTool },
        ],
        toolMetas,
        lastAssistant: final,
        currentAssistant: final,
        assistantMessageIndex: 2,
      });
      expect(payloads).toMatchObject([...earlier, { text: "Both files are fine." }]);
      const keepsNote = earlier.some((payload) => payload.text === note);
      expect(getReplyPayloadMetadata(payloads.at(-1) ?? {})?.precedingInputNoteIndexes).toEqual(
        keepsNote ? [0] : [0, 1],
      );
    },
  );

  it.each([
    { name: "speech only", text: "" },
    { name: "speech beside a caption", text: "Checking the first file." },
    { name: "speech beside a caption with the same words", text: "Spoken answer. Checking." },
    { name: "speech shown as text", text: "Spoken answer.", shown: "Spoken answer." },
    {
      name: "speech shown as text beside a caption",
      text: "Checking the first file. Spoken answer.",
      shown: "Spoken answer.",
    },
  ])("keeps authored speech from a steered tool call ($name)", ({ text, shown }) => {
    const tts = {
      tagged: true as const,
      text: "Spoken answer.",
      ...(shown ? { visibleText: shown } : {}),
    };
    const beforeTool: AssistantMessage = {
      ...makeAgentAssistantMessage({
        stopReason: "toolUse",
        content: [
          { type: "text", text },
          { type: "toolCall", id: "read-1", name: "read", arguments: {} },
        ],
      }),
      openclawDelivery: { tts },
    };
    const final = makeAgentAssistantMessage({
      content: [{ type: "text", text: "Both files are fine." }],
    });
    const payloads = buildPayloads({
      assistantTexts: [text, "Both files are fine."],
      answerSegments: [
        { textEnd: 1, messageEnd: 1, finalMessageStart: 1, lastAssistant: beforeTool },
      ],
      toolMetas: [{ toolName: "read", toolCallId: "read-1" }],
      lastAssistant: final,
      currentAssistant: final,
      assistantMessageIndex: 2,
    });
    expect(
      payloads.map((payload) => [payload.text || undefined, getReplyPayloadMetadata(payload)?.tts]),
    ).toEqual([
      [shown, tts],
      ["Both files are fine.", undefined],
    ]);
    expect(
      payloads.map((payload) => getReplyPayloadMetadata(payload)?.precedingInputSourceText),
    ).toEqual([shown ? text : undefined, undefined]);
  });

  it.each([
    ...["text", "input_text", "output_text"].map(
      (type) =>
        [type, ["First part.", "Second part.\nNO_REPLY"], "First part.\nSecond part."] as const,
    ),
    ["text", ["First part.", "Second part.\nNO_", "REPLY"], "First part.\nSecond part."],
    ["text", ["```text\nNO_REPLY", "```\nNO_REPLY"], "```text\nNO_REPLY\n```"],
  ] as const)(
    "preserves earlier segment source and boundaries after trailing cleanup: %s %s",
    (type, parts, expected) => {
      const earlier = makeAgentAssistantMessage({
        content: parts.map((text) => ({ type, text })) as AssistantMessage["content"],
      });
      const current = makeAgentAssistantMessage({
        content: [{ type: "text", text: "Final answer." }],
      });
      const payloads = buildPayloads({
        assistantTexts: [parts.join("\n"), "Final answer."],
        answerSegments: [
          { textEnd: 1, messageEnd: 1, finalMessageStart: 1, lastAssistant: earlier },
        ],
        lastAssistant: current,
        currentAssistant: current,
        assistantMessageIndex: 2,
      });
      expect(payloads.map((payload) => payload.text)).toEqual([expected, "Final answer."]);
      expect(earlier.content).toEqual(parts.map((text) => ({ type, text })));
    },
  );

  it("does not append a presentation failure after confirmed automatic source completion", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAgentAssistantMessage({
        stopReason: "error",
        errorMessage: "presentation failed after delivery",
        content: [],
      }),
      lastToolError: { toolName: "message", error: "presentation failed after delivery" },
      didDeliverSourceReplyViaMessageTool: true,
      sourceReplyDeliveryMode: "automatic",
    });

    expect(payloads).toEqual([]);
  });

  it("preserves rich-only internal message-tool source replies", () => {
    const presentation = {
      blocks: [{ type: "buttons", buttons: [{ label: "Approve", value: "approve" }] }],
    } satisfies MessagePresentation;
    const interactive = {
      blocks: [{ type: "buttons", buttons: [{ label: "Open", value: "open" }] }],
    } satisfies InteractiveReply;

    const payloads = buildPayloads({
      assistantTexts: ["ordinary final should stay private"],
      didSendViaMessagingTool: true,
      messagingToolSourceReplyPayloads: [{ presentation }, { interactive }],
      sourceReplyDeliveryMode: "message_tool_only",
      sessionKey: "agent:main",
      agentId: "main",
      runId: "run-1",
    });

    expect(payloads).toMatchObject([
      { presentation, text: undefined },
      { interactive, text: undefined },
    ]);
    payloads.forEach((payload, index) => {
      expect(getReplyPayloadMetadata(payload)).toMatchObject({
        deliverDespiteSourceReplySuppression: true,
        sourceReplyTranscriptMirror: {
          sessionKey: "agent:main",
          agentId: "main",
          idempotencyKey: `run-1:internal-source-reply:${index}`,
        },
      });
    });
  });

  it("renders an intentional Gateway restart as status", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "gateway_exec",
        error: "OpenClaw dynamic tool call aborted.",
        executionStarted: true,
      },
      runAborted: true,
      runStopReason: "restart",
      toolResultFormat: "markdown",
    });

    expect(payloads).toEqual([{ text: "Gateway restarting…" }]);
  });

  it("keeps exec commands and paths private without full verbosity", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "show last 20 lines of ~/.openclaw/workspace/memory/2026-06-04.md",
        error:
          "tail: cannot open '/home/user/.openclaw/workspace/memory/2026-06-04.md' for reading: No such file or directory",
      },
      verboseLevel: "off",
    });

    expectSingleToolErrorPayload(payloads, {
      title: "Exec",
      absentDetail: "/home/user/.openclaw/workspace/memory/2026-06-04.md",
    });
  });

  it("adds a tool warning when a tool failure leaves only reasoning", () => {
    const payloads = buildPayloads({
      lastAssistant: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "thinking", thinking: "Private reasoning only." }],
      } as AssistantMessage,
      lastToolError: {
        toolName: "message",
        error: "cross-context messaging denied",
        mutatingAction: true,
      },
      reasoningLevel: "on",
      thinkingLevel: "high",
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toMatchObject({ text: "Private reasoning only.", isReasoning: true });
    expect(payloads[1]).toMatchObject({
      text: "⚠️ Message failed",
      isError: true,
    });
  });

  it.each([
    ["exec", "Exec", "command failed"],
    ["write", "Write", "permission denied"],
  ])("shows %s tool error details when verbose mode is full", (toolName, title, error) => {
    const payloads = buildPayloads({
      lastToolError: { toolName, error },
      verboseLevel: "full",
    });
    expectSingleToolErrorPayload(payloads, { title, detail: error });
  });

  it("strips NO_REPLY text but keeps voice media directives", () => {
    const payloads = buildPayloads({
      assistantTexts: ["NO_REPLY\nMEDIA:/tmp/openclaw/tts-a/voice-a.opus\n[[audio_as_voice]]"],
    });

    expect(payloads).toMatchObject([
      {
        mediaUrl: "/tmp/openclaw/tts-a/voice-a.opus",
        mediaUrls: ["/tmp/openclaw/tts-a/voice-a.opus"],
        audioAsVoice: true,
        text: undefined,
      },
    ]);
  });

  it("preserves media directives when stored assistant text was reduced to visible text only", () => {
    const payloads = buildPayloads({
      assistantTexts: ["Attached image"],
      lastAssistant: {
        role: "assistant",
        stopReason: "stop",
        content: [
          signedText("MEDIA:/tmp/reply-image.png\nAttached image", "item_final", "final_answer"),
        ],
      } as AssistantMessage,
    });

    expectImagePayload(payloads);
  });
});

describe("cron completion after a delivered report", () => {
  const deliveredReport = {
    tool: "message",
    provider: "slack",
    to: "C_REPORTS",
    text: "The daily report is complete.",
  };
  const completedRun = {
    isCronTrigger: true,
    assistantTexts: ["NO_REPLY"],
    didSendViaMessagingTool: true,
    messagingToolSentTargets: [deliveredReport],
    lastToolError: {
      toolName: "codex_apps.slack.slack_read_thread",
      error: "429 RATE_LIMITED",
      mutatingAction: false,
    },
  };

  it.each([
    {
      name: "a send without visible content",
      messagingToolSentTargets: [{ ...deliveredReport, text: "", visible: false }],
    },
  ])("still reports failure for $name", ({ name: _name, ...overrides }) => {
    expect(buildPayloads({ ...completedRun, ...overrides })).toEqual([
      expect.objectContaining({ isError: true }),
    ]);
  });
});

describe("buildEmbeddedRunPayloads delivery recovery", () => {
  it("uses persisted delivery facts for a recovered final assistant", () => {
    const payloads = buildPayloads({
      lastAssistant: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Recovered answer" }],
        openclawDelivery: {
          audioAsVoice: true,
          replyToCurrent: true,
          replyToId: "message-7",
          tts: {
            tagged: true,
            text: "Recovered speech",
          },
        },
      } as AssistantMessage,
    });

    expect(payloads).toEqual([
      expect.objectContaining({
        text: "Recovered answer",
        audioAsVoice: true,
        replyToCurrent: true,
        replyToId: "message-7",
      }),
    ]);
    expect(getReplyPayloadMetadata(payloads[0]!)?.tts).toEqual({
      tagged: true,
      text: "Recovered speech",
    });
  });
});

describe("buildEmbeddedRunPayloads process-error warnings", () => {
  it("surfaces safe terminal diagnostics when verbose mode is off", () => {
    const dummyTelegramToken = `123456:${"A".repeat(28)}WXYZ`;
    const lastToolError = processError(
      { kind: "exit", exitCode: 7 },
      `SAFE_PROCESS_STDERR ${dummyTelegramToken}`,
    );
    const payloads = buildPayloads({ lastToolError, verboseLevel: "off" });

    expectSingleToolErrorPayload(payloads, {
      title: "Process",
      absentDetail: "SAFE_PROCESS_STDERR",
    });
    expect(payloads[0]?.text).not.toContain("wild-lagoon");
    expect(payloads[0]?.text).not.toContain(dummyTelegramToken);
    expect(payloads[0]?.text).toContain("exit 7");
    expect(payloads[0]?.text).not.toContain("/verbose");
  });

  it("shows a sanitized bounded error only at full verbosity", () => {
    const payloads = buildPayloads({
      lastToolError: processError({ kind: "exit", exitCode: 7 }, "SAFE_PROCESS_STDERR"),
      verboseLevel: "full",
    });

    expect(payloads[0]?.text).toContain("SAFE_PROCESS_STDERR");
    expect(payloads[0]?.text).not.toContain("/verbose full");
  });

  it.each([
    [{ kind: "signal", signal: "SIGKILL" }, "signal SIGKILL"],
    [{ kind: "timeout", timeoutKind: "overall-timeout" }, "timed out"],
    [{ kind: "timeout", timeoutKind: "no-output-timeout" }, "timed out waiting for output"],
  ] as const)("renders %j without fabricating an exit code", (reason, expected) => {
    const payloads = buildPayloads({
      lastToolError: processError(reason),
      verboseLevel: "off",
    });

    expect(payloads[0]?.text).toContain(expected);
    expect(payloads[0]?.text).not.toMatch(/exit -?\d+/u);
  });
});
