import fs from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { isActiveTurnTainted } from "../../../packages/agent-core/src/turn-taint.js";
import type { AgentMessage } from "../runtime/index.js";
import { createCliDispatchTranscriptRecorder } from "./cli-backend-dispatch-transcript.js";

const appendTranscriptMessage = vi.hoisted(() => vi.fn());

// mock-isolation: Inspect recorder output without opening or mutating a session database.
vi.mock("../../config/sessions/session-accessor.js", () => ({ appendTranscriptMessage }));

const appendedRecords = () =>
  appendTranscriptMessage.mock.calls.map((call) => ({
    scope: call[0] as Record<string, unknown>,
    message: (call[1] as { message: Record<string, unknown> }).message,
  }));

const scope = {
  sessionId: "recall-session",
  sessionKey: "agent:main:recall",
  agentId: "main",
  sessionFile: "sqlite://agents/main/recall-session",
  expectedLifecycleRevision: "revision-a",
  expectedWriterRunId: "run-transcript-test",
};
function createRecorder() {
  return createCliDispatchTranscriptRecorder({
    ...scope,
    runId: "run-transcript-test",
    prompt: "recall prompt",
    provider: "claude-cli",
    model: "claude-opus-4-8",
    senderIsOwner: true,
  });
}

const recallCall = { toolName: "memory_search", toolCallId: "call-1" };
const textContent = (text: string) => [{ type: "text", text }];
const assistantMessage = (text: string, stopReason: string) => ({
  role: "assistant",
  content: textContent(text),
  stopReason,
});
const recallContent = textContent('{"results":[{"id":"m1"}]}');
const recallDetails = { results: [{ id: "m1" }], debug: { backend: "builtin", hits: 1 } };
const messages = () => appendedRecords().map((record) => record.message);
const assistants = () => appendedRecords().filter((record) => record.message.role === "assistant");

beforeEach(() => {
  appendTranscriptMessage.mockReset();
  appendTranscriptMessage.mockResolvedValue({ appended: true, message: {}, messageId: "m" });
});

const recallCases = ["wrapped", "bare-array", "quarantined", "ambiguous"] as const;
it.each(recallCases)("mirrors %s recall and its provenance", async (shape) => {
  const recorder = createRecorder();
  if (shape === "ambiguous") {
    recorder.noteToolResultTaint();
  }
  const details = shape === "wrapped" ? recallDetails : undefined;
  const result = shape === "wrapped" ? { content: recallContent, details } : recallContent;
  recorder.noteToolEvent({
    phase: "start",
    ...recallCall,
    args: { query: "wings" },
  });
  recorder.noteToolEvent({
    phase: "result",
    ...recallCall,
    result,
    isError: false,
    resultContentSource:
      shape === "wrapped" ? "network" : shape === "quarantined" ? "untrusted-memory" : undefined,
  });
  await recorder.finalize("Lemon pepper.");

  expect(appendedRecords()[0]?.scope).toMatchObject(scope);
  expect(messages()).toMatchObject([
    {
      role: "user",
      content: textContent("recall prompt"),
      __openclaw: { senderIsOwner: true },
    },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call-1",
          name: "memory_search",
          arguments: { query: "wings" },
        },
      ],
      stopReason: "toolUse",
    },
    {
      role: "toolResult",
      ...recallCall,
      content: recallContent,
      details,
      isError: false,
    },
    assistantMessage("Lemon pepper.", "stop"),
  ]);
  const metadata = messages()
    .slice(1)
    .map((message) => message["__openclaw"]);
  expect(metadata).toEqual([
    undefined,
    shape === "wrapped"
      ? { resultContentSource: "network" }
      : shape === "quarantined" || shape === "ambiguous"
        ? { turnTainted: true }
        : { turnTainted: false },
    shape === "bare-array" ? undefined : { turnTainted: true },
  ]);
});

it("retains host-observed recall when interrupted before assistant output", async () => {
  const saved: AgentMessage[] = [];
  appendTranscriptMessage.mockImplementation(
    async (_scope: unknown, { message }: { message: AgentMessage }) => {
      saved.push(structuredClone(message));
      return { appended: true, message, messageId: "m" };
    },
  );
  const recorder = createRecorder();
  recorder.noteToolEvent({ phase: "start", ...recallCall });
  recorder.noteToolResultTaint();
  recorder.noteToolEvent({ phase: "result", ...recallCall, result: recallContent });
  await recorder.finalize();
  expect(saved.at(-1)?.role).toBe("toolResult");
  expect(isActiveTurnTainted(saved)).toBe(true);
});

it("bounds a long CLI tool result and saves its full text", async () => {
  const huge = `${"cli row\n".repeat(20_000)}CLI-END`;
  const recorder = createRecorder();
  recorder.noteToolEvent({ phase: "start", toolName: "Bash", toolCallId: "call-big" });
  recorder.noteToolEvent({
    phase: "result",
    toolName: "Bash",
    toolCallId: "call-big",
    result: huge,
  });
  await recorder.finalize("done");

  const stored = messages().find((message) => message.role === "toolResult")!;
  const text = (stored.content as Array<{ text: string }>)[0]!.text;
  const spill = isRecord(stored.details) ? stored.details.spill : undefined;
  const file = isRecord(spill) && typeof spill.path === "string" ? spill.path : "";
  onTestFinished(() => fs.rm(file, { force: true }));
  expect(text.length).toBeLessThan(huge.length);
  expect(text).toContain(`Full output: ${file}`);
  expect(text).toMatch(/CLI-END/u);
  expect(await fs.readFile(file, "utf8")).toContain(huge);
});

it("redacts continue_delegate attachment bytes at the transcript persistence boundary", async () => {
  const recorder = createRecorder();
  const secret = "CLI_TRANSCRIPT_CONTINUATION_ATTACHMENT_SECRET";
  const attachmentName = "CLI_TRANSCRIPT_ATTACHMENT_NAME_MUST_NOT_ECHO.md";
  recorder.noteToolEvent({
    phase: "start",
    toolName: "continue_delegate",
    toolCallId: "continue-attachment-call",
    args: {
      task: "carry this snapshot",
      attachments: [{ name: attachmentName, content: secret, mimeType: "text/markdown" }],
    },
  });
  // sessions_spawn owns its regular transcript semantics; only continuation
  // snapshot input is redacted at this durable transcript boundary.
  recorder.noteToolEvent({
    phase: "start",
    toolName: "sessions_spawn",
    toolCallId: "spawn-attachment-call",
    args: { attachments: [{ name: "brief.md", content: secret }] },
  });
  await recorder.finalize();

  // appendTranscriptMessage is the canonical persistence accessor. Serialize
  // the exact message objects it received rather than asserting replay output.
  const calls = messages();
  const persistedContinueDelegateBytes = JSON.stringify(calls[1]);
  expect(persistedContinueDelegateBytes).not.toContain(secret);
  expect(persistedContinueDelegateBytes).not.toContain(attachmentName);
  expect(persistedContinueDelegateBytes).toContain("__OPENCLAW_REDACTED__");
  expect(calls).toContainEqual(
    expect.objectContaining({
      content: [
        expect.objectContaining({
          name: "sessions_spawn",
          arguments: { attachments: [{ name: "brief.md", content: secret }] },
        }),
      ],
    }),
  );
});

it("survives a failed append and publishes later tool records before finalization", async () => {
  appendTranscriptMessage.mockRejectedValueOnce(new Error("store unavailable"));
  const recorder = createRecorder();
  recorder.noteToolEvent({
    phase: "result",
    toolName: "memory_search",
    result: { content: [], details: { status: "unavailable", error: "backend offline" } },
    isError: true,
  });
  await vi.waitFor(() => {
    expect(messages().find((message) => message.role === "toolResult")).toMatchObject({
      toolName: "memory_search",
      details: { status: "unavailable", error: "backend offline" },
      isError: true,
    });
  });
  await expect(recorder.finalize("text")).resolves.toBeUndefined();
  expect(messages().at(-1)).toMatchObject(assistantMessage("text", "stop"));
});

it.each([
  { finalText: undefined, count: 1 },
  { finalText: "full final answer", count: 2 },
])("flushes then finalizes $finalText without duplicates", async ({ finalText, count }) => {
  const recorder = createRecorder();
  recorder.noteAssistantText("partial before kill");
  recorder.flushAssistantSnapshot();
  recorder.noteToolEvent({
    phase: "result",
    ...recallCall,
    resultContentSource: "untrusted-memory",
  });
  await vi.waitFor(() => expect(assistants()).toHaveLength(1));
  await recorder.finalize(finalText);
  expect(assistants()).toHaveLength(count);
  expect(assistants()[0]?.message["__openclaw"]).toBeUndefined();
  if (finalText) {
    expect(assistants().at(-1)?.message["__openclaw"]).toEqual({ turnTainted: true });
  }
  expect(assistants()[0]?.message).toMatchObject(
    assistantMessage("partial before kill", "aborted"),
  );
  if (finalText) {
    expect(assistants()[1]?.message).toMatchObject(assistantMessage(finalText, "stop"));
  }
});
