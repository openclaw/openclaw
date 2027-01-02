import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { resolveDynamicToolServerRequestTimeoutMs } from "./dynamic-tool-execution.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import type { JsonObject, JsonValue } from "./protocol.js";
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
import { CodexServerRequests } from "./server-requests.js";

setupRunAttemptTestHooks();

const HOUR_MS = 3_600_000;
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

async function startCommandBesidePauses(name: string, commandTool = "save_note") {
  const harness = createStartedThreadHarness();
  if (!("waitForServerRequestHandler" in harness)) {
    throw new Error("Pause tests need the in-process app-server client");
  }
  const params = createParams(path.join(tempDir, `${name}.jsonl`), tempDir);
  setCodexTestModelSupportsTools(params, true);
  params.runtimePlan = createCodexRuntimePlanFixture();
  params.timeoutMs = HOUR_MS;
  const stop = new AbortController();
  params.abortSignal = stop.signal;
  const order: string[] = [];
  const commandStarted = createDeferred<void>();
  const finishCommand = createDeferred<void>();
  const command = {
    ...createRuntimeDynamicTool(commandTool),
    getExecutionTimeoutMs: () => HOUR_MS,
    execute: vi.fn(async () => {
      commandStarted.resolve();
      await finishCommand.promise;
      order.push("command settled");
      throw new Error("command failed");
    }),
  };
  const pause = {
    ...createRuntimeDynamicTool("sessions_yield"),
    execute: vi.fn(async () => {
      order.push("pause");
      return { content: [{ type: "text" as const, text: "Nothing pending." }], details: {} };
    }),
  };
  setCodexTestToolFactory(params, () => [command, pause, createRuntimeDynamicTool("read_note")]);
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  const answers = new Map<string | number, JsonValue | undefined>();
  const requests = new CodexServerRequests(({ id, result }) => {
    answers.set(id ?? "", result);
  });
  requests.handlers.add(await harness.waitForServerRequestHandler());
  const call = (id: string, tool: string, callId = id) =>
    requests.handle({
      id,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId,
        namespace: null,
        tool,
        arguments: {},
      },
    });
  const commandAnswer = call("command", commandTool);
  await commandStarted.promise;
  return {
    answers,
    call,
    commandAnswer,
    finishCommand,
    harness,
    order,
    run,
    stop,
    close: async () => {
      finishCommand.resolve();
      harness.close();
      await Promise.allSettled([run]);
    },
  };
}

it("runs pauses after a command that was already running in the same turn", async () => {
  const turn = await startCommandBesidePauses("command-and-pauses");
  try {
    const pauses = [turn.call("pause-1", "sessions_yield"), turn.call("pause-2", "sessions_yield")];
    await turn.call("later", "read_note");
    expect(turn.answers.get("later")).toMatchObject({ success: true });
    turn.finishCommand.resolve();
    await Promise.all([turn.commandAnswer, ...pauses]);

    expect(turn.order).toEqual(["command settled", "pause", "pause"]);
    expect(turn.answers.get("command")).toMatchObject({ success: false });
    expect(turn.answers.get("pause-1")).toMatchObject({ success: true });
    expect(turn.answers.get("pause-2")).toMatchObject({ success: true });
    await turn.harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await turn.run;
  } finally {
    await turn.close();
  }
});

it("answers a repeated pause request after a command that outlasts the default limit", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const turn = await startCommandBesidePauses("repeated-pause");
  try {
    const pauses = [
      turn.call("pause-request", "sessions_yield", "pause"),
      turn.call("repeated-request", "sessions_yield", "pause"),
    ];
    await turn.call("later", "read_note");
    await vi.advanceTimersByTimeAsync(resolveDynamicToolServerRequestTimeoutMs() + 1);
    expect([...turn.answers.keys()]).toEqual(["later"]);
    turn.finishCommand.resolve();
    await Promise.all([turn.commandAnswer, ...pauses]);

    expect(turn.order).toEqual(["command settled", "pause"]);
    expect(turn.answers.get("pause-request")).toMatchObject({ success: true });
    expect(turn.answers.get("repeated-request")).toMatchObject({ success: true });
    await turn.harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await turn.run;
  } finally {
    await turn.close();
    vi.useRealTimers();
  }
});

it("ends a pause and its repeated request when the turn is stopped", async () => {
  const turn = await startCommandBesidePauses("stopped-pause");
  try {
    const pauses = [
      turn.call("pause-request", "sessions_yield", "pause"),
      turn.call("repeated-request", "sessions_yield", "pause"),
    ];
    await turn.call("later", "read_note");
    expect([...turn.answers.keys()]).toEqual(["later"]);
    turn.stop.abort();
    await Promise.all(pauses);

    expect(turn.order).toEqual([]);
    expect(turn.answers.get("pause-request")).toMatchObject({ success: false });
    expect(turn.answers.get("repeated-request")).toMatchObject({ success: false });
  } finally {
    await turn.close();
  }
});

it.each(["gateway_process", "sandbox_process"])(
  "pauses without waiting for a running %s call",
  async (tool) => {
    const turn = await startCommandBesidePauses(`pause-beside-${tool}`, tool);
    try {
      const pause = turn.call("pause", "sessions_yield");
      await vi.waitFor(() => expect(turn.answers.get("pause")).toMatchObject({ success: true }));
      expect(turn.order).toEqual(["pause"]);
      turn.finishCommand.resolve();
      await Promise.all([turn.commandAnswer, pause]);
      await turn.harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await turn.run;
    } finally {
      await turn.close();
    }
  },
);
