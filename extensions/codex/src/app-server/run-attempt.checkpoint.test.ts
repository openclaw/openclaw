import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "./protocol.js";
import { itemNotification, rawItemCompleted, turnCompleted } from "./protocol.test-helpers.js";
import { observeAttemptProjectionReady } from "./run-attempt-lifecycle.test-support.js";
import {
  createParams,
  createTestParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { readCodexMirroredSessionHistoryMessages } from "./session-history.js";
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();

function agentMessage(id: string, phase: string, text: string) {
  return { type: "agentMessage", id, phase, text };
}
function commandExecution(id: string, aggregatedOutput: string) {
  return {
    type: "commandExecution",
    id,
    command: "transcript",
    status: "completed",
    aggregatedOutput,
    exitCode: 0,
  };
}

async function checkpointParams() {
  const params = createTestParams();
  await attachSqliteSessionTarget(params, path.join(tempDir, "sessions.sqlite"), params.sessionId);
  return params;
}

async function startCheckpointAttempt(params: ReturnType<typeof createParams>) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const waitForProjection = observeAttemptProjectionReady();
  const harness = createStartedThreadHarness();
  const run = runCodexAppServerAttempt(params);
  await Promise.race([
    waitForProjection(),
    run.then(() => {
      throw new Error("Codex attempt ended before projection activation");
    }),
  ]);
  return {
    harness,
    run,
    raw: (item: JsonObject) => harness.notify(rawItemCompleted(item)),
    completed: (item: JsonObject) => harness.notify(itemNotification("item/completed", item)),
  };
}

describe("runCodexAppServerAttempt", () => {
  it.each(["none", "confirmed", "withdrawn"] as const)(
    "persists commentary across item ID changes and publishes only the current answer (handoff: %s)",
    async (handoff) => {
      const params = await checkpointParams();
      const onAgentEvent = vi.fn<NonNullable<typeof params.onAgentEvent>>();
      params.onAgentEvent = onAgentEvent;
      let wanted = handoff !== "none";
      params.pluginRuntimeRefreshPending = () => wanted;
      const { harness, run, completed } = await startCheckpointAttempt(params);
      for (const phase of ["commentary", "final_answer"] as const) {
        const text = phase === "commentary" ? "Checking the workspace." : "The work is complete.";
        await harness.notify(
          itemNotification("item/started", agentMessage(`${phase}-preview`, phase, "")),
        );
        await harness.notify({
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: `${phase}-preview`,
            delta: text,
          },
        });
        await completed(agentMessage(`${phase}-completed`, phase, text));
      }
      if (handoff === "withdrawn") {
        wanted = false;
      }
      await harness.notify(
        turnCompleted({
          id: "turn-1",
          status: "completed",
          items: [agentMessage("final_answer-completed", "final_answer", "The work is complete.")],
        }),
      );
      const result = await run;
      const confirmed = handoff === "confirmed";
      expect(result.assistantTexts).toEqual(["The work is complete."]);
      expect(Boolean(result.assistantTranscriptOwned)).toBe(!confirmed);
      const replacements = onAgentEvent.mock.calls
        .map(([event]) => event)
        .filter((event) => event.stream === "assistant" && event.data.replace === true);
      expect(replacements.map((event) => event.data.text)).toEqual(
        confirmed ? [] : ["The work is complete."],
      );
      const messages = await readTranscriptMessagesByIdentity(params);
      expect(
        messages
          .filter((message) => message.role === "assistant")
          .map((message) => message.content),
      ).toEqual([
        [{ type: "text", text: "Checking the workspace." }],
        ...(confirmed ? [] : [[{ type: "text", text: "The work is complete." }]]),
      ]);
      expect(messages).not.toContainEqual(
        expect.objectContaining({
          __openclaw: expect.objectContaining({
            mirrorIdentity: expect.stringContaining("preview"),
          }),
        }),
      );
    },
  );

  it("checkpoints individual reasoning occurrences around work and retains them once after settlement", async () => {
    const params = await checkpointParams();
    const { harness, run, raw, completed } = await startCheckpointAttempt(params);
    const reasoning = (id: string, text: string) => ({
      type: "reasoning",
      id,
      summary: [text],
      content: [],
    });
    await harness.notify(itemNotification("item/started", reasoning("reason-1", "")));
    await harness.notify({
      method: "item/reasoning/summaryTextDelta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "reason-1",
        summaryIndex: 0,
        delta: "Draft",
      },
    });
    await completed(reasoning("reason-1", "Checking the boundaries."));
    expect((await readTranscriptMessagesByIdentity(params)).at(-1)).toMatchObject({
      content: [{ type: "thinking", thinking: "Checking the boundaries." }],
      __openclaw: { mirrorIdentity: "turn-1:reasoning:reason-1" },
    });
    await harness.notify(itemNotification("item/started", reasoning("orphan", "")));
    await harness.notify({
      method: "item/reasoning/summaryTextDelta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "orphan",
        summaryIndex: 0,
        delta: "Interrupted check.",
      },
    });
    await harness.notify({
      method: "error",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        willRetry: true,
        error: { message: "Stream interrupted", codexErrorInfo: "other" },
      },
    });
    await completed(agentMessage("commentary-1", "commentary", "Running the check."));
    await raw({
      type: "function_call",
      call_id: "check",
      name: "exec_command",
      arguments: '{"cmd":"check"}',
    });
    await completed(commandExecution("check", "OK"));
    await raw({ type: "function_call_output", call_id: "check", output: "OK" });
    await completed(reasoning("reason-2", "Checking the boundaries."));
    const checkpoint = await readTranscriptMessagesByIdentity(params);
    expect(checkpoint.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(checkpoint.at(-1)).toMatchObject({
      content: [{ type: "thinking", thinking: "Checking the boundaries." }],
      __openclaw: { mirrorIdentity: "turn-1:reasoning:reason-2" },
    });
    await harness.notify(
      turnCompleted({
        id: "turn-1",
        status: "completed",
        items: [
          reasoning("reason-1", "Checking the boundaries."),
          reasoning("reason-2", "Checking the boundaries."),
          agentMessage("answer", "final_answer", "Done."),
        ],
      }),
    );
    await run;
    const messages = await readTranscriptMessagesByIdentity(params);
    expect(messages.slice(0, checkpoint.length)).toEqual(checkpoint);
    expect(messages.slice(checkpoint.length)).toMatchObject([
      { content: [{ type: "thinking", thinking: "Interrupted check." }] },
      { content: [{ type: "text", text: "Done." }] },
    ]);
  });

  it("saves a finished answer as a step once something follows it", async () => {
    const params = await checkpointParams();
    const { harness, run, completed } = await startCheckpointAttempt(params);
    await completed(agentMessage("answer-1", "final_answer", "First answer."));
    expect(await readTranscriptMessagesByIdentity(params)).toHaveLength(1);
    await completed(agentMessage("note", "commentary", "Checking."));
    await completed(agentMessage("answer-2", "final_answer", "Second answer."));
    await completed({ type: "reasoning", id: "reason", summary: ["Thinking."], content: [] });
    await completed(commandExecution("command", "output"));
    expect((await readTranscriptMessagesByIdentity(params))[1]?.stopReason).toBe("toolUse");
    expect(
      (await readTranscriptMessagesByIdentity(params)).slice(1).map(({ content }) => content),
    ).toMatchObject([
      [{ type: "text", text: "First answer." }],
      [{ type: "text", text: "Checking." }],
      [{ type: "text", text: "Second answer." }],
      [{ type: "thinking", thinking: "Thinking." }],
      [{ type: "toolCall" }],
      [{ type: "text", text: "output" }],
    ]);
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
  });

  it("checkpoints the complete native response, not the earlier execution preview", async () => {
    const params = await checkpointParams();
    await readCodexMirroredSessionHistoryMessages(params);
    const { harness, run, raw, completed } = await startCheckpointAttempt(params);
    await raw({
      type: "function_call",
      call_id: "long-command",
      name: "exec_command",
      arguments: JSON.stringify({ cmd: "transcript", max_output_tokens: 24_000 }),
    });
    await completed({
      ...commandExecution("long-command", "RAW STDOUT"),
      status: "failed",
      exitCode: 1,
    });
    expect((await readTranscriptMessagesByIdentity(params)).map((message) => message.role)).toEqual(
      ["user", "assistant"],
    );
    const output = " \r\n" + "transcript 😀\n".repeat(12_000) + "END OF RESPONSE\r\n ";
    await raw({ type: "function_call_output", call_id: "long-command", output });
    const checkpoint = await readTranscriptMessagesByIdentity(params);
    expect(checkpoint[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "long-command",
      isError: true,
      details: { exitCode: 1 },
      content: [{ type: "text", text: output }],
      __openclaw: { toolOutput: { source: "provider-response", modelInput: "unverified" } },
    });
    await raw({
      type: "custom_tool_call",
      call_id: "outer-exec",
      name: "exec",
      input: "text(await tools.exec_command({cmd: 'transcript'}))",
    });
    await completed(commandExecution("nested-command", "nested stdout"));
    expect(await readTranscriptMessagesByIdentity(params)).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        toolCallId: "nested-command",
        details: expect.objectContaining({ exitCode: 0 }),
        __openclaw: expect.objectContaining({
          toolOutput: { source: "execution", modelInput: "unverified" },
        }),
      }),
    );
    await raw({ type: "custom_tool_call_output", call_id: "outer-exec", output });
    expect(await readTranscriptMessagesByIdentity(params)).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        toolCallId: "outer-exec",
        content: [{ type: "text", text: output }],
      }),
    );
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    expect((await readTranscriptMessagesByIdentity(params))[2]).toEqual(checkpoint[2]);
  });

  it("checkpoints raw patch output and network provenance without persisting commentary", async () => {
    const params = await checkpointParams();
    params.config = { ...params.config, ui: { prefs: { chatPersistCommentary: false } } };
    const { harness, run, raw, completed } = await startCheckpointAttempt(params);
    const patchId = "patch-1";
    await raw({
      type: "custom_tool_call",
      call_id: patchId,
      name: "apply_patch",
      input: "*** Begin Patch\n*** Add File: example.txt\n+saved\n*** End Patch\n",
    });
    await completed({
      type: "fileChange",
      id: patchId,
      status: "completed",
      changes: [{ path: "example.txt", kind: { type: "add" } }],
    });
    const beforeRawOutput = await readTranscriptMessagesByIdentity(params);
    expect(beforeRawOutput.map((message) => message.role)).toEqual(["user", "assistant"]);
    await completed({
      type: "webSearch",
      id: "search-1",
      status: "completed",
      query: "saved file",
    });
    expect(await readTranscriptMessagesByIdentity(params)).toEqual(beforeRawOutput);
    await raw({
      type: "custom_tool_call_output",
      call_id: patchId,
      output: "Success. Updated the following files:\nA example.txt",
    });
    await completed(
      agentMessage("network-commentary", "commentary", "The search confirms the result."),
    );
    const checkpoint = await readTranscriptMessagesByIdentity(params);
    expect(checkpoint.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "toolResult",
    ]);
    expect(JSON.stringify(checkpoint[2])).toContain("Success. Updated the following files:");
    expect(checkpoint[4]).toMatchObject({ __openclaw: { resultContentSource: "network" } });
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    const finalMessages = await readTranscriptMessagesByIdentity(params);
    expect(new Set(finalMessages.map((message) => message.idempotencyKey)).size).toBe(
      checkpoint.length,
    );
    expect(finalMessages).toEqual(checkpoint);
  });
});
