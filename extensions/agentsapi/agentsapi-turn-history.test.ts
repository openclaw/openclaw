import type { Turn } from "openai/resources/beta/agents/sessions/turns";
import type { setActiveEmbeddedRun } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createTurnHistoryHarness,
  registerTurnHistoryContract,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { runInHarnessToolAuthorityForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, expect, it, vi } from "vitest";
import { runAgentsApiAttempt } from "./agentsapi-attempt.js";
import { createAttemptParams } from "./agentsapi-attempt.test-helpers.js";
import { AgentsApiClient, type AgentsApiEvent, type AgentsApiItem } from "./agentsapi-client.js";
import { createHostedSession, createTurn } from "./agentsapi.test-support.js";

const usage = {
  input_tokens: 1,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 1,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 2,
} as Turn["usage"];

function createService(play: () => Promise<void>, steerStartsTurn: boolean) {
  const turns = [createTurn({ id: "turn-1", status: "in_progress", completed_at: null })];
  const items: AgentsApiItem[] = [];
  const events: AgentsApiEvent[] = [];
  let wake = Promise.withResolvers<void>();
  let status: "in_progress" | "idle" = "in_progress";
  let playing: Promise<void> | undefined;
  let inputs = 0;
  const send = (event: AgentsApiEvent) => {
    events.push(event);
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  const add = (
    item: Partial<AgentsApiItem> & Pick<AgentsApiItem, "type">,
    turn = turns.at(-1)!,
  ) => {
    const saved = {
      id: `item-${items.length + 1}`,
      turn_id: turn.id,
      status: "completed",
      ...item,
    } as AgentsApiItem;
    items.push(saved);
    send({ type: "agent.session.turn.item.done", item: saved });
  };
  const settle = (turnStatus: "completed" | "cancelled") => {
    const id = turns.at(-1)!.id;
    turns[turns.length - 1] = createTurn({ id, status: turnStatus, usage });
    return { id, status: turnStatus, subagent_id: null };
  };
  const say = async (text: string, phase?: "commentary") =>
    add({ type: "message", role: "assistant", phase, content: [{ type: "output_text", text }] });
  const client = AgentsApiClient.prototype;
  vi.spyOn(client, "create").mockResolvedValue("session-fixture");
  vi.spyOn(client, "artifacts").mockResolvedValue([]);
  vi.spyOn(client, "turn").mockImplementation(async (_session, id) =>
    turns.find((turn) => turn.id === id)!,
  );
  vi.spyOn(client, "turns").mockImplementation(async () => [...turns]);
  vi.spyOn(client, "items").mockImplementation(async (_session, turnId) =>
    items.filter((item) => !turnId || item.turn_id === turnId),
  );
  vi.spyOn(client, "session").mockImplementation(async () => createHostedSession(status));
  vi.spyOn(client, "cancel").mockImplementation(async () => {
    settle("cancelled");
    status = "idle";
  });
  vi.spyOn(client, "message").mockImplementation(async (_session, text) => {
    inputs += 1;
    if (inputs > 1 && steerStartsTurn) {
      await say("LATE ANSWER");
      settle("completed");
      turns.push(createTurn({ id: "turn-2", status: "in_progress", completed_at: null }));
    }
    add({ type: "message", role: "user", content: [{ type: "input_text", text }] });
    playing ??= Promise.resolve()
      .then(play)
      .finally(() => {
        if (status === "in_progress") {
          status = "idle";
          send({ type: "agent.session.turn.completed", turn: settle("completed") });
        }
      });
    void playing.catch(() => {});
  });
  vi.spyOn(client, "subscribe").mockImplementation(async (_session, signal) =>
    (async function* () {
      const aborted = new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
      void aborted.catch(() => {});
      for (let index = 0; ; index += 1) {
        while (index >= events.length) {
          await Promise.race([wake.promise, aborted]);
        }
        yield events[index]!;
      }
    })(),
  );
  return {
    say,
    tool: async (id: string) =>
      add({ type: "command_execution", command: id, cwd: "/workspace", exit_code: 0, output: id }),
    finished: async () => await playing,
  };
}

const harness = createTurnHistoryHarness<
  { note: (text: string) => Promise<void> },
  { abortSignal?: AbortSignal; steerStartsTurn?: boolean },
  Awaited<ReturnType<typeof runAgentsApiAttempt>>
>(async (run, play, options) => {
  let active: Parameters<typeof setActiveEmbeddedRun>[1] | undefined;
  vi.spyOn(
    await import("openclaw/plugin-sdk/agent-harness-runtime"),
    "setActiveEmbeddedRun",
  ).mockImplementation((_sessionId, registered) => {
    active = registered;
    return undefined;
  });
  setRuntimeConfigSnapshot({});
  const shown: unknown[] = [];
  const service = createService(
    async () =>
      await play({
        say: async (text) => {
          await service.say(text);
          await vi.waitFor(() => expect(shown).toContain(text));
        },
        note: async (text) => await service.say(text, "commentary"),
        tool: async (id) => {
          await service.tool(id);
          await vi.waitFor(() => expect(shown).toContain(`result:${id}`));
        },
        steer: async (text) => {
          await active?.queueMessage(text, { userTurnTranscriptRecorder: run.steerRecorder(text) });
        },
      }),
    options?.steerStartsTurn ?? false,
  );
  const target = { ...run.scope, sessionEntry: undefined };
  const params = createAttemptParams({
    ...target,
    sessionTarget: target,
    sessionFile: "session.json",
    workspaceDir: run.workspaceDir,
    agentDir: run.workspaceDir,
    config: {},
    prompt: run.prompt,
    runId: run.runId,
    timeoutMs: 30_000,
    abortSignal: options?.abortSignal,
    disableTools: true,
    onAgentEvent: ({ stream, data }) => {
      shown.push(
        stream === "command_output" && data.phase === "end" ? `result:${data.output}` : data.text,
      );
    },
    userTurnTranscriptRecorder: run.promptRecorder,
    hostCapabilities: { assertActive: () => {}, createToolSurfaceAsync: async () => [] },
  });
  const result = await runInHarnessToolAuthorityForTest(params, "agentsapi", (admitted) =>
    runAgentsApiAttempt(
      admitted,
      undefined,
      async () => {},
      () => {},
      () => {},
      target,
      () => ({}),
      new WeakMap(),
    ),
  );
  await service.finished();
  return result;
});

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
});

registerTurnHistoryContract(harness);

it("keeps an answer that finishes right after a steer starts the next turn", async () => {
  await harness.run(
    async ({ steer, say }) => {
      await steer("STEER");
      await say("SHORT ANSWER");
    },
    { steerStartsTurn: true },
  );
  expect(await harness.rows()).toEqual([
    "user:PROMPT",
    "user:STEER",
    "assistant:LATE ANSWER",
    "assistant:SHORT ANSWER",
  ]);
});

it("keeps a progress note below the answer it followed", async () => {
  await harness.run(async ({ say, note, tool }) => {
    await say("ANSWER");
    await note("NOTE");
    await tool("t1");
    await say("LAST");
  });
  expect(await harness.rows()).toEqual([
    "user:PROMPT",
    "assistant:ANSWER",
    "assistant:NOTE",
    "call:1",
    "result:1",
    "assistant:LAST",
  ]);
});

it("shows the answer once when only a tool follows it", async () => {
  const result = await harness.run(async ({ say, tool }) => {
    await say("ANSWER");
    await tool("t1");
  });
  expect(result.assistantTexts).toEqual(["ANSWER"]);
  expect((await harness.messages()).at(-1)).toMatchObject({
    stopReason: "stop",
    content: [{ type: "text", text: "ANSWER" }],
    openclawDisplayContent: [],
  });
});
