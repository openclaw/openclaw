import type { AcpRuntimeEvent } from "acpx/runtime";
import type { consumeAcpTurnStream } from "openclaw/plugin-sdk/acp-runtime";
import type {
  AgentHarnessAttemptParamsV2,
  setActiveEmbeddedRun,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resetGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { runInHarnessToolAuthorityForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  readVisibleSessionTranscriptMessageEntries,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { appendSqliteSessionTranscriptEventForTest } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const streamMock = vi.hoisted(() => ({ consume: vi.fn<typeof consumeAcpTurnStream>() }));
vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>()),
  consumeAcpTurnStream: streamMock.consume,
}));

const scope = {
  agentId: "agent-1",
  sessionId: "session-1",
  sessionKey: "agent:agent-1:session-1",
  storePath: "",
};
let state: OpenClawTestState;
beforeEach(async () => {
  state = await createOpenClawTestState({ prefix: "acpx-transcript-", applyEnv: true });
  resetGlobalHookRunner();
  streamMock.consume.mockReset();
  scope.storePath = resolveStorePath(undefined, { agentId: scope.agentId });
  await upsertSessionEntry({ ...scope, entry: { sessionId: scope.sessionId, updatedAt: 1 } });
  await appendSqliteSessionTranscriptEventForTest({
    ...scope,
    event: { type: "session", id: scope.sessionId, version: 3, cwd: state.workspaceDir },
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await state.cleanup();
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

function userRecorder(text: string, runId: string, steerTargetRunId?: string) {
  let entryId: string | undefined;
  return {
    hasPersisted: () => entryId !== undefined,
    isBlocked: () => false,
    getAdmissionReceipt: () => ({ entryId }),
    resolveMessage: async () => undefined,
    persistApproved: async () => {
      const appended = await appendSessionTranscriptMessageByIdentity({
        ...scope,
        message: {
          role: "user",
          content: text,
          timestamp: Date.now(),
          idempotencyKey: `${runId}:user`,
          ...(steerTargetRunId ? { __openclaw: { steerTargetRunId } } : {}),
        },
      });
      entryId = appended?.messageId;
    },
    markSentToProvider: () => {},
  };
}

async function savedRows() {
  return (await readVisibleSessionTranscriptMessageEntries(scope)).flatMap(({ message }) => {
    if (message.role === "toolResult") {
      return [`result:${message.toolCallId}`];
    }
    if (message.role !== "user" && message.role !== "assistant") {
      return [];
    }
    return typeof message.content === "string"
      ? [`${message.role}:${message.content}`]
      : message.content.flatMap((block) =>
          block.type === "text"
            ? [`${message.role}:${block.text}`]
            : block.type === "toolCall"
              ? [`call:${block.id}`]
              : [],
        );
  });
}

type Turn = {
  send: (...events: AcpRuntimeEvent[]) => Promise<void>;
  steer: (text: string) => Promise<void>;
};

async function runTurn(
  play: (turn: Turn) => Promise<void>,
  overrides: Partial<AgentHarnessAttemptParamsV2> = {},
) {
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
    await play({
      send: async (...events) => {
        for (const event of events) {
          if (event.type === "text_delta" || event.type === "tool_call") {
            await params.onOutputEvent?.(event);
          }
        }
      },
      steer: async (text) => {
        await active?.messageInjectionV2?.queueMessageAsync?.(
          text,
          { userTurnTranscriptRecorder: userRecorder(text, "run-steer", "run-1") as never },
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
    advertisesHttpMcp: async () => false,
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
  const prompt = userRecorder("PROMPT", "run-1");
  await prompt.persistApproved();
  const input = {
    agentId: scope.agentId,
    config: {},
    hostCapabilities: { assertActive: () => {} },
    model: { api: "acp", id: "test-model", contextWindow: 128_000 },
    modelId: "test-model",
    prompt: "PROMPT",
    provider: "acpx",
    runId: "run-1",
    sessionFile: "session.json",
    sessionId: scope.sessionId,
    sessionKey: scope.sessionKey,
    timeoutMs: 2 ** 31 - 1,
    userTurnTranscriptRecorder: prompt,
    workspaceDir: state.workspaceDir,
    ...overrides,
  } as unknown as AgentHarnessAttemptParamsV2;
  return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
    runAcpHarnessAttempt({
      input: prepared as AgentHarnessAttemptParamsV2,
      runtime,
      agent: "fixture",
      harnessId: "acp-fixture",
      label: "Fixture ACP",
      command: ["fixture"],
      generationSignal: new AbortController().signal,
    }),
  );
}

it("saves every answer, tool call and steer once, in the order they happened", async () => {
  const beforeSteer = [
    "user:PROMPT",
    "assistant:LOOKING",
    "call:t1",
    "result:t1",
    "assistant:LONG ANSWER",
    "user:STEER",
  ];
  const result = await runTurn(async ({ send, steer }) => {
    await send(say("LOOKING"), tool("t1", "in_progress"), tool("t1", "completed"));
    await send(say("LONG "), say("ANSWER"));
    await steer("STEER");
    expect(await savedRows()).toEqual(beforeSteer);
    await send(tool("t2", "in_progress"), tool("t2", "completed"), say("SHORT ANSWER"));
  });
  expect(result.terminal).toEqual({ kind: "ok" });
  expect(await savedRows()).toEqual([
    ...beforeSteer,
    "call:t2",
    "result:t2",
    "assistant:SHORT ANSWER",
  ]);
  expect(result.assistantTexts).toEqual(["SHORT ANSWER"]);
});

it("splits an answer that continues after a steer without repeating it", async () => {
  const result = await runTurn(async ({ send, steer }) => {
    await send(say("FIRST HALF"));
    await steer("STEER");
    await send(say(" SECOND HALF"));
  });
  expect(result.lastAssistant?.content).toEqual([{ type: "text", text: "FIRST HALF SECOND HALF" }]);
  expect((await savedRows()).map((row) => row.replace(/: +/u, ":"))).toEqual([
    "user:PROMPT",
    "assistant:FIRST HALF",
    "user:STEER",
    "assistant:SECOND HALF",
  ]);
});

it("keeps a short answer above the steer that follows it", async () => {
  await runTurn(async ({ send, steer }) => {
    await send(say("No"));
    await steer("STEER");
    await send(tool("t1", "in_progress"), tool("t1", "completed"), say("ANSWER"));
  });
  expect(await savedRows()).toEqual([
    "user:PROMPT",
    "assistant:No",
    "user:STEER",
    "call:t1",
    "result:t1",
    "assistant:ANSWER",
  ]);
});

it("ends with the completed answer, shown once, when only a tool follows it", async () => {
  await runTurn(async ({ send }) => {
    await send(say("ANSWER"), tool("t1", "in_progress"), tool("t1", "completed"));
  });
  const rows = (await readVisibleSessionTranscriptMessageEntries(scope)).map(
    ({ message }) => message,
  );
  expect(rows).toHaveLength(5);
  expect(rows[1]).toMatchObject({ stopReason: "toolUse", content: [{ text: "ANSWER" }] });
  expect(rows.at(-1)).toMatchObject({
    stopReason: "stop",
    content: [{ type: "text", text: "ANSWER" }],
    openclawDisplayContent: [],
  });
});

it("keeps an answer above a tool that is first reported when it is done", async () => {
  await runTurn(async ({ send }) => {
    await send(say("LOOKING"), tool("t1", "completed"), say("ANSWER"));
  });
  expect(await savedRows()).toEqual([
    "user:PROMPT",
    "assistant:LOOKING",
    "call:t1",
    "result:t1",
    "assistant:ANSWER",
  ]);
});

it("keeps finished work when the turn is stopped", async () => {
  const stop = new AbortController();
  const result = await runTurn(
    async ({ send }) => {
      await send(say("LOOKING"), tool("t1", "in_progress"), tool("t1", "completed"));
      await send(say("ANSWER"), tool("t2", "in_progress"));
      stop.abort();
    },
    { abortSignal: stop.signal },
  );
  expect(result.terminal.kind).toBe("aborted");
  expect(await savedRows()).toEqual([
    "user:PROMPT",
    "assistant:LOOKING",
    "call:t1",
    "result:t1",
    "assistant:ANSWER",
  ]);
});

it("does not save a silent reply as an answer", async () => {
  await runTurn(async ({ send }) => {
    await send(say("NO_REPLY"), tool("t1", "in_progress"), tool("t1", "completed"));
    await send(say("ANSWER"));
  });
  expect(await savedRows()).toEqual(["user:PROMPT", "call:t1", "result:t1", "assistant:ANSWER"]);
});
