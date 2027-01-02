import "../../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { isActiveTurnTainted } from "../../../packages/agent-core/src/turn-taint.js";
import { resolveStorePath, upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../plugin-sdk/session-transcript-runtime.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import type { AgentMessage } from "../runtime/index.js";
import { createCliDispatchTranscriptRecorder } from "./cli-backend-dispatch-transcript.js";

const scope = {
  sessionId: "recall-session",
  sessionKey: "agent:main:recall",
  agentId: "main",
  storePath: "",
};
let state: OpenClawTestState;
function createRecorder(abortSignal?: AbortSignal) {
  return createCliDispatchTranscriptRecorder({
    ...scope,
    abortSignal,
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
const messages = async () =>
  (await readVisibleSessionTranscriptMessageEntries(scope)).map(
    ({ message }) => message as AgentMessage & { __openclaw?: Record<string, unknown> },
  );
const assistants = async () => (await messages()).filter(({ role }) => role === "assistant");

beforeEach(async () => {
  state = await createOpenClawTestState({ prefix: "cli-dispatch-", applyEnv: true });
  scope.storePath = resolveStorePath(undefined, { agentId: scope.agentId });
  await upsertSessionEntry({ ...scope, entry: { sessionId: scope.sessionId, updatedAt: 1 } });
});
afterEach(async () => {
  await state.cleanup();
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

  const saved = await messages();
  expect(saved).toMatchObject([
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
      ...(details ? { details } : {}),
      isError: false,
    },
    assistantMessage("Lemon pepper.", "stop"),
  ]);
  const metadata = saved.slice(1).map(({ __openclaw }) => {
    const { runId: _runId, ...taint } = __openclaw ?? {};
    return Object.keys(taint).length ? taint : undefined;
  });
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
  const recorder = createRecorder();
  recorder.noteToolEvent({ phase: "start", ...recallCall });
  recorder.noteToolResultTaint();
  recorder.noteToolEvent({ phase: "result", ...recallCall, result: recallContent });
  await recorder.finalize();
  const saved = await messages();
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

  const stored = (await messages()).find((message) => message.role === "toolResult")!;
  const [block] = stored.content;
  const text = block?.type === "text" ? block.text : "";
  const spill = isRecord(stored.details) ? stored.details.spill : undefined;
  const file = isRecord(spill) && typeof spill.path === "string" ? spill.path : "";
  onTestFinished(() => fs.rm(file, { force: true }));
  expect(text.length).toBeLessThan(huge.length);
  expect(text).toContain(`Full output: ${file}`);
  expect(text).toMatch(/CLI-END/u);
  expect(await fs.readFile(file, "utf8")).toContain(huge);
});

it("keeps recall evidence readable before the run ends", async () => {
  const recorder = createRecorder();
  const result = { content: [], details: { status: "unavailable", error: "backend offline" } };
  recorder.noteToolEvent({ phase: "result", toolName: "memory_search", result, isError: true });
  await vi.waitFor(async () => {
    expect((await messages()).at(-1)).toMatchObject({
      role: "toolResult",
      toolName: "memory_search",
      details: result.details,
      isError: true,
    });
  }, 10_000);
  await recorder.finalize("text");
  expect((await messages()).at(-1)).toMatchObject(assistantMessage("text", "stop"));
});

it("saves every message once after the database was locked", async () => {
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: state.env });
  const lock = new DatabaseSync(database.path);
  onTestFinished(() => lock.close());
  lock.exec("BEGIN IMMEDIATE");
  const recorder = createRecorder(new AbortController().signal);
  recorder.noteToolEvent({ phase: "start", ...recallCall });
  recorder.noteToolEvent({ phase: "result", ...recallCall, result: recallContent });
  const finished = recorder.finalize("answer");
  await sleep(7_000);
  lock.exec("COMMIT");
  await finished;
  expect((await messages()).map(({ role }) => role)).toEqual([
    "user",
    "assistant",
    "toolResult",
    "assistant",
  ]);
}, 60_000);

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
  await vi.waitFor(async () => expect(await assistants()).toHaveLength(1), 10_000);
  await recorder.finalize(finalText);
  const saved = await assistants();
  expect(saved).toHaveLength(count);
  expect(saved[0]).toMatchObject(assistantMessage("partial before kill", "aborted"));
  expect(saved[0]?.["__openclaw"]?.turnTainted).toBeUndefined();
  if (finalText) {
    expect(saved[1]).toMatchObject({
      ...assistantMessage(finalText, "stop"),
      __openclaw: { turnTainted: true },
    });
  }
});
