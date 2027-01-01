import type { AcpRuntimeEvent } from "acpx/runtime";
import type { consumeAcpTurnStream } from "openclaw/plugin-sdk/acp-runtime";
import type {
  AgentHarnessAttemptParamsV2,
  setActiveEmbeddedRun,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createTurnHistoryHarness,
  registerTurnHistoryContract,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { resetGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { runInHarnessToolAuthorityForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const streamMock = vi.hoisted(() => ({ consume: vi.fn<typeof consumeAcpTurnStream>() }));
vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>()),
  consumeAcpTurnStream: streamMock.consume,
}));

beforeEach(() => {
  resetGlobalHookRunner();
  streamMock.consume.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const say = (text: string): AcpRuntimeEvent => ({ type: "text_delta", stream: "output", text });
const tool = (toolCallId: string, status: "in_progress" | "completed"): AcpRuntimeEvent => ({
  type: "tool_call",
  toolCallId,
  status,
  title: toolCallId,
  text: toolCallId,
  tag: status === "completed" ? "tool_call_update" : "tool_call",
  ...(status === "completed" ? { rawOutput: `${toolCallId} output` } : {}),
});

const harness = createTurnHistoryHarness<
  { send: (...events: AcpRuntimeEvent[]) => Promise<void> },
  { abortSignal?: AbortSignal; generationSignal?: AbortSignal; hostCapabilities?: object },
  Awaited<ReturnType<typeof runAcpHarnessAttempt>>
>(async (run, play, options) => {
  let active: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
  vi.spyOn(
    await import("openclaw/plugin-sdk/agent-harness-runtime"),
    "setActiveEmbeddedRun",
  ).mockImplementation((_sessionId, registered) => {
    active = registered;
    return undefined;
  });
  streamMock.consume.mockImplementation(async (params) => {
    await params.onPromptStarted?.({ authoritative: true });
    const send = async (...events: AcpRuntimeEvent[]) => {
      for (const event of events) {
        if (event.type === "text_delta" || event.type === "tool_call") {
          await params.onOutputEvent?.(event);
        }
      }
    };
    await play({
      send,
      say: async (text) => await send(say(text)),
      tool: async (id) => await send(tool(id, "in_progress"), tool(id, "completed")),
      steer: async (text) => {
        await active?.messageInjectionV2?.queueMessageAsync?.(
          text,
          { userTurnTranscriptRecorder: run.steerRecorder(text) },
          {
            assertCurrent: () => {},
            prepareCurrent: async () => {},
            compatAssertCurrent: () => {},
          },
          "source-bound",
        );
      },
    });
    return { sawOutput: true, terminalStatus: "completed" };
  });
  const runtime = {
    advertisesAntigravity: async () => false,
    advertisesHttpMcp: async () => Boolean(options?.hostCapabilities),
    advertisesSystemPromptAppend: async () => false,
    getCapabilities: async () => ({ controls: [], steer: true }),
    getStatus: async () => ({ models: { currentModelId: "test-model" } }),
    setModel: async () => {},
    steerTurn: async (request: { assertActive?: () => void }) => request.assertActive?.(),
    close: async () => {},
    shutdown: async () => {},
    ensureSession: async () => ({
      sessionKey: "native-1",
      runtimeSessionName: "native-1",
      backend: "acpx",
    }),
  } as unknown as CompleteAcpRuntime;
  const input = {
    ...run.scope,
    config: {},
    hostCapabilities: { assertActive: () => {} },
    model: { api: "acp", id: "test-model", contextWindow: 128_000 },
    modelId: "test-model",
    prompt: run.prompt,
    provider: "acpx",
    runId: run.runId,
    sessionFile: "session.json",
    timeoutMs: 2 ** 31 - 1,
    userTurnTranscriptRecorder: run.promptRecorder,
    workspaceDir: run.workspaceDir,
    ...options,
  } as unknown as AgentHarnessAttemptParamsV2;
  return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
    runAcpHarnessAttempt({
      input: prepared as AgentHarnessAttemptParamsV2,
      runtime,
      agent: "fixture",
      harnessId: "acp-fixture",
      label: "Fixture ACP",
      command: ["fixture"],
      generationSignal: options?.generationSignal ?? new AbortController().signal,
    }),
  );
});

registerTurnHistoryContract(harness);

it("keeps the answer above a tool that is still running when the turn is stopped", async () => {
  const stop = new AbortController();
  await harness.run(
    async ({ send }) => {
      await send(say("ANSWER"), tool("t1", "in_progress"));
      stop.abort();
    },
    { abortSignal: stop.signal },
  );
  expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:ANSWER"]);
});

it.each(["plugin reload", "no tool event"])("orders the final reply: %s", async (end) => {
  const delivered = new AbortController();
  const reload = new AbortController();
  const args = { action: "send", final: true, message: "DONE" };
  await harness.run(
    async ({ send }) => {
      await send(say("LOOKING"));
      if (end === "plugin reload") {
        await send(tool("t1", "in_progress"));
        reload.abort();
        throw new Error("agent exited");
      }
      delivered.abort();
    },
    {
      generationSignal: reload.signal,
      hostCapabilities: {
        assertActive: () => {},
        openToolLoopback: async () => ({
          url: "http://127.0.0.1:1/mcp",
          headers: {},
          toolNames: ["message"],
          finalSourceReplySignal: delivered.signal,
          readFinalSourceReply: () => ({ name: "message", args, text: "Sent" }),
          close: async () => delivered.abort(),
        }),
      },
    },
  );
  expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:LOOKING", "call:1", "result:1"]);
  expect((await harness.messages()).slice(2, 4)).toMatchObject([
    { content: [{ type: "toolCall", name: "message", arguments: args }] },
    { isError: false, content: [{ type: "text", text: "Sent" }] },
  ]);
});

it("replies to a channel with only the text after the last tool call", async () => {
  const result = await harness.run(async ({ say: answer, tool: work }) => {
    await answer("LONG ANSWER");
    await work("t1");
    await answer("SHORT ANSWER");
  });
  expect(result.assistantTexts).toEqual(["SHORT ANSWER"]);
});

it("splits an answer that continues after a steer without repeating it", async () => {
  await harness.run(async ({ send, steer }) => {
    await send(say("FIRST HALF"));
    await steer("STEER");
    await send(say(" SECOND HALF"));
  });
  expect((await harness.rows()).map((row) => row.replace(/: +/u, ":"))).toEqual([
    "user:PROMPT",
    "assistant:FIRST HALF",
    "user:STEER",
    "assistant:SECOND HALF",
  ]);
});

it("keeps a short answer above the steer that follows it", async () => {
  await harness.run(async ({ send, steer }) => {
    await send(say("No"));
    await steer("STEER");
    await send(tool("t1", "in_progress"), tool("t1", "completed"), say("ANSWER"));
  });
  expect(await harness.rows()).toEqual([
    "user:PROMPT",
    "assistant:No",
    "user:STEER",
    "call:1",
    "result:1",
    "assistant:ANSWER",
  ]);
});

it("ends with the completed answer, shown once, when only a tool follows it", async () => {
  await harness.run(async ({ send }) => {
    await send(say("ANSWER"), tool("t1", "in_progress"), tool("t1", "completed"));
  });
  const rows = await harness.messages();
  expect(rows).toHaveLength(5);
  expect(rows[1]).toMatchObject({ stopReason: "toolUse", content: [{ text: "ANSWER" }] });
  expect(rows.at(-1)).toMatchObject({
    stopReason: "stop",
    content: [{ type: "text", text: "ANSWER" }],
    openclawDisplayContent: [],
  });
});

it("keeps an answer above a tool that is first reported when it is done", async () => {
  await harness.run(async ({ send }) => {
    await send(say("LOOKING"), tool("t1", "completed"), say("ANSWER"));
  });
  expect(await harness.rows()).toEqual([
    "user:PROMPT",
    "assistant:LOOKING",
    "call:1",
    "result:1",
    "assistant:ANSWER",
  ]);
});

it("does not save a silent reply as an answer", async () => {
  await harness.run(async ({ send }) => {
    await send(say("NO_REPLY"), tool("t1", "in_progress"), tool("t1", "completed"));
    await send(say("ANSWER"));
  });
  expect(await harness.rows()).toEqual(["user:PROMPT", "call:1", "result:1", "assistant:ANSWER"]);
});
