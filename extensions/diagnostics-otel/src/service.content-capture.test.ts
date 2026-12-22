import {
  emitTrustedDiagnosticEventWithPrivateData as emit,
  waitForDiagnosticEventsDrained,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { expect, test } from "vitest";
import { installRealOtelSdkTestHarness } from "./service.real-sdk.test-support.js";
import {
  CHILD_SPAN_ID,
  createTestTrace,
  MODEL_CALL_FIXTURE,
  startOtelService,
} from "./service.test-helpers.js";

const sdk = installRealOtelSdkTestHarness({ replaceTraceProvider: true });
const content = { userPrompt: "run the task", finalResponse: "task complete" };
const run = {
  runId: "run-capture",
  trace: createTestTrace(CHILD_SPAN_ID),
};
const harness = { ...run, harnessId: "claude-cli" };

const redactionCases = ["password", "API_KEY", "token", "secret"].flatMap((key) =>
  (
    [
      ["LF", "\n"],
      ["CR", "\r"],
      ["CRLF", "\r\n"],
      ["tab", "\t"],
    ] as const
  ).flatMap(([separatorName, separator]) =>
    [false, true].map((nested) => ({
      label: `${key}/${separatorName}/${nested ? "nested" : "plain"}`,
      text: `notes "quoted" \\ path 🦊${separator}${key}=qz7canary9${separator}done`,
      expectedText: `notes "quoted" \\ path 🦊${separator}${key}=***${separator}done`,
      nested,
    })),
  ),
);
redactionCases.push({
  label: "original mixed assignments",
  text: "notes\npassword=DUMMY0NOT0A0REAL0SECRET0QZ7\nAPI_KEY=DUMMY0NOT0A0REAL0SECRET0QZ7\ttoken=DUMMY0NOT0A0REAL0SECRET0QZ7\r\nsecret=DUMMY0NOT0A0REAL0SECRET0QZ7",
  expectedText: "notes\npassword=DUMMY0…0QZ7\nAPI_KEY=***\ttoken=DUMMY0…0QZ7\r\nsecret=DUMMY0…0QZ7",
  nested: false,
});

test.each(redactionCases)(
  "redacts captured strings before JSON escaping: $label",
  async ({ text, expectedText, nested }) => {
    const { service, ctx } = await startOtelService({ traces: true, captureContent: true });
    const modelContent = (value: string) => ({
      inputMessages: [{ role: "user", content: nested ? [{ type: "text", text: value }] : value }],
      outputMessages: [
        { role: "assistant", content: nested ? [{ type: "text", text: value }] : value },
      ],
      toolDefinitions: [
        { name: "example", description: value, parameters: { type: "object", description: value } },
      ],
    });
    const toolContent = (value: string) => ({
      toolInput: { command: nested ? { text: value, flags: [false, 2, null] } : value },
      toolOutput: { result: nested ? { text: value, flags: [false, 2, null] } : value },
    });
    emit(
      { type: "model.call.completed", ...MODEL_CALL_FIXTURE, durationMs: 10 },
      { modelContent: modelContent(text) },
    );
    emit(
      {
        type: "tool.execution.completed",
        ...run,
        toolName: "example",
        toolCallId: "tool-capture",
        durationMs: 10,
      },
      { toolContent: toolContent(text) },
    );
    await waitForDiagnosticEventsDrained();
    await service.stop?.(ctx);
    const expectedModel = modelContent(expectedText);
    const expectedTool = toolContent(expectedText);
    const inputMessages = [{ role: "user", parts: [{ type: "text", content: expectedText }] }];
    const outputMessages = [
      { role: "assistant", parts: [{ type: "text", content: expectedText }] },
    ];
    for (const [name, expectedAttributes] of [
      [
        "openclaw.model.call",
        {
          "gen_ai.input.messages": inputMessages,
          "input.value": inputMessages,
          "gen_ai.output.messages": outputMessages,
          "output.value": outputMessages,
          "gen_ai.tool.definitions": [{ type: "function", ...expectedModel.toolDefinitions[0] }],
          "openclaw.content.input_messages": expectedModel.inputMessages,
          "openclaw.content.output_messages": expectedModel.outputMessages,
          "openclaw.content.tool_definitions": expectedModel.toolDefinitions,
        },
      ],
      [
        "openclaw.tool.execution",
        {
          "gen_ai.tool.call.arguments": expectedTool.toolInput,
          "gen_ai.tool.call.result": expectedTool.toolOutput,
          "openclaw.content.tool_input": expectedTool.toolInput,
          "openclaw.content.tool_output": expectedTool.toolOutput,
        },
      ],
    ] as const) {
      const attributes = sdk.exporter
        .getFinishedSpans()
        .find((span) => span.name === name)?.attributes;
      for (const [key, expected] of Object.entries(expectedAttributes)) {
        const value = attributes?.[key];
        expect(value, key).toBeTypeOf("string");
        expect(JSON.parse(String(value)), key).toEqual(expected);
      }
    }
  },
);

test.each([
  ["message", true, false],
  ["message", false, false],
  ["run", true, false],
  ["run", false, false],
  ["harness", true, true],
  ["harness", false, true],
  ["harness", true, false],
  ["harness-error", true, false],
] as const)(
  "exports %s content with capture=%s, startup prompt=%s",
  async (kind, captureContent, startupPrompt) => {
    const { service, ctx } = await startOtelService({ traces: true, captureContent });
    let name: string;
    if (kind === "message") {
      emit(
        {
          type: "message.processed",
          channel: "webchat",
          durationMs: 5,
          outcome: "completed",
        },
        { messageContent: content },
      );
      name = "openclaw.message.processed";
    } else if (kind === "run") {
      emit({ type: "run.started", ...run }, undefined);
      emit(
        { type: "run.completed", ...run, durationMs: 60, outcome: "completed" },
        { messageContent: content },
      );
      name = "openclaw.run";
    } else {
      emit(
        { type: "harness.run.started", ...harness },
        startupPrompt ? { harnessContent: { userPrompt: content.userPrompt } } : undefined,
      );
      const privateData = {
        harnessContent: startupPrompt ? { finalResponse: content.finalResponse } : content,
      };
      const terminal =
        kind === "harness-error"
          ? ({ type: "harness.run.error", phase: "cleanup", errorCategory: "other" } as const)
          : ({ type: "harness.run.completed", outcome: "completed" } as const);
      emit({ ...harness, ...terminal, durationMs: 100 }, privateData);
      name = "openclaw.harness.run";
    }
    await waitForDiagnosticEventsDrained();
    await service.stop?.(ctx);
    const attributes = sdk.exporter
      .getFinishedSpans()
      .find((span) => span.name === name)?.attributes;
    expect(attributes?.["openclaw.outcome"]).toBe(kind === "harness-error" ? "error" : "completed");
    if (captureContent) {
      expect(attributes).toMatchObject({
        "input.value": content.userPrompt,
        "output.value": content.finalResponse,
      });
    } else {
      expect(Object.hasOwn(attributes ?? {}, "input.value")).toBe(false);
      expect(Object.hasOwn(attributes ?? {}, "output.value")).toBe(false);
    }
  },
);

test.each([false, true])(
  "exports chat.send phase session identity only with content capture (capture=%s)",
  async (captureContent) => {
    const { service, ctx } = await startOtelService({ traces: true, captureContent });
    emit({
      type: "diagnostic.phase.completed",
      name: "chat.send.persist",
      startedAt: Date.now() - 10,
      endedAt: Date.now(),
      durationMs: 10,
      details: { stage: "request", sessionId: "session-capture", runId: "run-capture" },
    });
    await waitForDiagnosticEventsDrained();
    await service.stop?.(ctx);
    const span = sdk.exporter
      .getFinishedSpans()
      .find((candidate) => candidate.name === "openclaw.diagnostic.phase");
    expect(span?.attributes["openclaw.phase.detail.stage"]).toBe("request");
    expect(span?.attributes["openclaw.phase.detail.sessionId"]).toBe(
      captureContent ? "session-capture" : undefined,
    );
    expect(span?.attributes["openclaw.phase.detail.runId"]).toBe(
      captureContent ? "run-capture" : undefined,
    );
  },
);
