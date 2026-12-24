import path from "node:path";
import { expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import type { JsonObject } from "./protocol.js";
import {
  createCodexRuntimePlanFixture,
  createParams,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

const SCRIPT = "call_script";
const NOTE = "exec-11111111-2222-4333-8444-555555555555";
const REPLY = "exec-66666666-7777-4888-8999-aaaaaaaaaaaa";

it("completes the turn when a script's final reply interrupts the script", async () => {
  const harness = createStartedThreadHarness();
  const params = createParams(path.join(tempDir, "script-reply.jsonl"), tempDir);
  setCodexTestModelSupportsTools(params, true);
  params.runtimePlan = createCodexRuntimePlanFixture();
  params.sourceReplyDeliveryMode = "message_tool_only";
  params.messageChannel = "discord";
  params.currentChannelId = "123";
  const openParameters = { type: "object", properties: {}, additionalProperties: true };
  const saveNote = { ...createRuntimeDynamicTool("save_note"), parameters: openParameters };
  const message = {
    ...createRuntimeDynamicTool("message"),
    parameters: openParameters,
    execute: vi.fn(async () => ({
      content: [{ type: "text" as const, text: "Sent." }],
      details: {
        ok: true,
        messageDelivery: {
          status: "settled",
          partialDelivery: false,
          createdThreadIds: [],
          sourceReplyDelivered: true,
        },
      },
    })),
  };
  setCodexTestToolFactory(params, () => [saveNote, message]);
  const run = runCodexAppServerAttempt(params);
  try {
    await run.waitForTurnAccepted();
    await harness.notify({
      method: "rawResponseItem/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          type: "custom_tool_call",
          name: "exec",
          call_id: SCRIPT,
          input: "await tools.save_note({}); await tools.message({});",
        },
      },
    });
    await harness.notify({
      method: "rawResponse/completed",
      params: { threadId: "thread-1", turnId: "turn-1", responseId: "script-response" },
    });
    const call = (callId: string, tool: string, args: JsonObject) =>
      harness.handleServerRequest({
        id: callId,
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId,
          namespace: null,
          tool,
          arguments: args,
        },
      });
    await expect(call(NOTE, "save_note", { text: "remember" })).resolves.toMatchObject({
      success: true,
    });
    await expect(
      call(REPLY, "message", { action: "send", message: "Done for now." }),
    ).resolves.toMatchObject({ success: true });
    await harness.waitForMethod("turn/interrupt");
    const result = await run;

    expect(saveNote.execute).toHaveBeenCalledOnce();
    expect(message.execute).toHaveBeenCalledOnce();
    expect(result.didDeliverSourceReplyViaMessageTool).toBe(true);
    expect(readAttemptTerminal(result)).toMatchObject({ aborted: false, promptError: null });
    expect(result.messagesSnapshot.filter(({ role }) => role === "toolResult")).toMatchObject([
      { toolCallId: NOTE, isError: false },
      { toolCallId: REPLY, isError: false },
      {
        toolCallId: SCRIPT,
        toolName: "exec",
        isError: false,
        details: { status: "interrupted", reason: "message" },
        __openclaw: { toolOutput: { outcome: "unknown" } },
      },
    ]);
  } finally {
    harness.close();
    await Promise.allSettled([run]);
  }
});
