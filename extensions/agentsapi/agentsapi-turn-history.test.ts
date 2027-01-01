import type { Turn } from "openai/resources/beta/agents/sessions/turns";
import { createAgentHarnessToolCallMessage } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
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
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { createSessionTurnHistory } from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { runAgentsApiAttempt } from "./agentsapi-attempt.js";
import { createAttemptParams } from "./agentsapi-attempt.test-helpers.js";
import { AgentsApiClient, type AgentsApiEvent, type AgentsApiItem } from "./agentsapi-client.js";
import { buildAgentsApiHistoryContext } from "./agentsapi-history.js";
import { recordAgentsApiToolTranscript } from "./agentsapi-transcript.js";
import { createHostedSession, createTurn } from "./agentsapi.test-support.js";

const usage = {
  input_tokens: 1,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 1,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 2,
} as Turn["usage"];

const patience = { timeout: 10_000 };

type Missed = {
  turn: "in_progress" | "completed";
  items: Array<Partial<AgentsApiItem>>;
  firstRead?: "fails" | "hangs";
};

const command = (id: string) => ({
  type: "command_execution",
  command: id,
  cwd: "/workspace",
  exit_code: 0,
  output: id,
});

function createService(
  play: () => Promise<void>,
  steerStartsTurn: boolean,
  missed?: Missed,
  lostWhileSending?: string,
) {
  const turns = missed
    ? [
        createTurn({
          id: "turn-1",
          status: missed.turn,
          ...(missed.turn === "in_progress" ? { completed_at: null } : {}),
        }),
      ]
    : [];
  const items = (missed?.items ?? []).map(
    (item, index) =>
      Object.assign(
        { id: `missed-${index}`, turn_id: "turn-1", status: "completed" },
        item,
      ) as AgentsApiItem,
  );
  const events: AgentsApiEvent[] = [];
  let wake = Promise.withResolvers<void>();
  let status: "in_progress" | "idle" = "in_progress";
  let playing: Promise<void> | undefined;
  let inputs = 0;
  const streamFailure = Promise.withResolvers<never>();
  const dropped = Promise.withResolvers<void>();
  const reconnected = Promise.withResolvers<void>();
  let subscriptions = 0;
  void streamFailure.promise.catch(() => {});
  const send = (event: AgentsApiEvent) => {
    events.push(event);
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  const add = (
    item: Partial<AgentsApiItem> & Pick<AgentsApiItem, "type">,
    turn = turns.at(-1)!,
    delivered = true,
  ) => {
    const saved = {
      id: `item-${items.length + 1}`,
      turn_id: turn.id,
      status: "completed",
      ...item,
    } as AgentsApiItem;
    items.push(saved);
    if (delivered) {
      send({ type: "agent.session.turn.item.done", item: saved });
    }
  };
  const settle = (turnStatus: "completed" | "cancelled") => {
    const id = turns.at(-1)!.id;
    turns[turns.length - 1] = createTurn({ id, status: turnStatus, usage });
    return { id, status: turnStatus, subagent_id: null };
  };
  const say = async (
    text: string,
    phase?: "commentary" | "final_answer",
    itemStatus = "completed",
  ) =>
    add({
      type: "message",
      role: "assistant",
      phase,
      status: itemStatus,
      content: [{ type: "output_text", text }],
    });
  const client = AgentsApiClient.prototype;
  vi.spyOn(client, "create").mockResolvedValue("session-fixture");
  vi.spyOn(client, "artifacts").mockResolvedValue([]);
  vi.spyOn(client, "turn").mockImplementation(async (_session, id) =>
    turns.find((turn) => turn.id === id)!,
  );
  vi.spyOn(client, "turns").mockImplementation(async (_session, _signal, after, latest) =>
    latest ? turns.slice(-1) : turns.slice(turns.findIndex((turn) => turn.id === after) + 1),
  );
  let firstRead = missed?.firstRead;
  vi.spyOn(client, "items").mockImplementation(async (_session, turnId, signal) => {
    const problem = firstRead;
    firstRead = undefined;
    if (problem === "hangs") {
      await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
    }
    if (problem) {
      throw new Error("The service could not list items");
    }
    return items.filter((item) => !turnId || item.turn_id === turnId);
  });
  vi.spyOn(client, "session").mockImplementation(async () => createHostedSession(status));
  vi.spyOn(client, "cancel").mockImplementation(async () => {
    settle("cancelled");
    status = "idle";
  });
  vi.spyOn(client, "message").mockImplementation(async (_session, text) => {
    inputs += 1;
    if (turns.at(-1)?.status !== "in_progress") {
      turns.push(
        createTurn({ id: `turn-${turns.length + 1}`, status: "in_progress", completed_at: null }),
      );
    }
    if (inputs > 1 && steerStartsTurn) {
      await say("LATE ANSWER");
      settle("completed");
      turns.push(createTurn({ id: "turn-2", status: "in_progress", completed_at: null }));
    }
    add({ type: "message", role: "user", content: [{ type: "input_text", text }] });
    if (lostWhileSending) {
      add(
        {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: lostWhileSending }],
        },
        undefined,
        false,
      );
      dropped.resolve();
      await reconnected.promise;
    }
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
  vi.spyOn(client, "subscribe").mockImplementation(async (_session, signal) => {
    subscriptions += 1;
    const first = subscriptions === 1;
    const start = first ? 0 : events.length;
    if (!first) {
      reconnected.resolve();
    }
    return (async function* () {
      const aborted = new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      });
      void aborted.catch(() => {});
      let live = true;
      void dropped.promise.then(() => {
        live = !first;
      });
      for (let index = start; ; index += 1) {
        while (index >= events.length) {
          await Promise.race([
            wake.promise,
            aborted,
            streamFailure.promise,
            ...(first ? [dropped.promise] : []),
          ]);
          if (!live) {
            return;
          }
        }
        yield events[index]!;
      }
    })();
  });
  return {
    say,
    tool: async (id: string) => add(command(id)),
    finishMissed: (output: string) => {
      const item = Object.assign(items[0]!, { status: "completed", exit_code: 0, output });
      send({ type: "agent.session.turn.item.done", item: { ...item, output: null } });
    },
    fail: () => {
      status = "idle";
      settle("completed");
      streamFailure.reject(new Error("The service closed the stream"));
    },
    finished: async () => await playing,
  };
}

const harness = createTurnHistoryHarness<
  {
    note: (text: string) => Promise<void>;
    finish: (text: string) => Promise<void>;
    cutOff: (text: string) => Promise<void>;
    finishMissed: (output: string) => void;
    fail: () => void;
  },
  {
    abortSignal?: AbortSignal;
    steerStartsTurn?: boolean;
    missed?: Missed;
    lostWhileSending?: string;
  },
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
          await vi.waitFor(() => expect(shown).toContain(text), patience);
        },
        note: async (text) => await service.say(text, "commentary"),
        finish: async (text) => await service.say(text, "final_answer"),
        cutOff: async (text) => await service.say(text, "final_answer", "incomplete"),
        finishMissed: (output) => service.finishMissed(output),
        fail: () => service.fail(),
        tool: async (id) => {
          await service.tool(id);
          await vi.waitFor(() => expect(shown).toContain(`result:${id}`), patience);
        },
        steer: async (text) => {
          await active?.queueMessage(text, { userTurnTranscriptRecorder: run.steerRecorder(text) });
        },
      }),
    options?.steerStartsTurn ?? false,
    options?.missed,
    options?.lostWhileSending,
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

it.each([
  {
    name: "goes on",
    turn: "in_progress" as const,
    rows: ["assistant:MISSED", "call:1", "result:1"],
  },
  { name: "has ended", turn: "completed" as const, rows: ["call:1", "result:1"] },
])("puts what a restart missed above new replies when the turn $name", async ({ turn, rows }) => {
  await harness.run(
    async ({ say, tool }) => {
      await say("ANSWER");
      await tool("t2");
      await say("LAST");
    },
    {
      missed: {
        turn,
        items: [
          {
            type: "message",
            role: "assistant",
            phase: "commentary",
            content: [{ type: "output_text", text: "MISSED" }],
          },
          command("t1"),
        ],
      },
    },
  );
  expect(await harness.rows()).toEqual([
    "user:PROMPT",
    ...rows,
    "assistant:ANSWER",
    "call:2",
    "result:2",
    "assistant:LAST",
  ]);
});

it.each(["fails", "hangs"] as const)(
  "keeps a new turn going when reading earlier work %s",
  async (firstRead) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(Math.ceil(ms / 100)));
    const result = await harness.run(async ({ note }) => await note("ANSWER"), {
      missed: { turn: "completed", items: [command("t1")], firstRead },
    });
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:ANSWER"]);
  },
);

it.each([
  { name: "some", output: "building" },
  { name: "no", output: null },
])(
  "puts a command picked up with $name output above the answer that follows it",
  async ({ output }) => {
    await harness.run(
      async ({ finishMissed, say }) => {
        await vi.waitFor(async () => expect(await harness.rows()).toContain("call:1"), patience);
        finishMissed("building\nsuccess");
        await say("ANSWER");
      },
      {
        missed: {
          turn: "in_progress",
          items: [{ ...command("t1"), status: "in_progress", exit_code: null, output }],
        },
      },
    );
    expect(await harness.rows()).toEqual(["user:PROMPT", "call:1", "result:1", "assistant:ANSWER"]);
    expect((await harness.messages()).find(({ role }) => role === "toolResult")).toMatchObject({
      content: [{ type: "text", text: "building\nsuccess" }],
    });
  },
);

it("puts what a dropped connection missed above newer answers", async () => {
  await harness.run(async ({ say }) => await say("ANSWER"), { lostWhileSending: "MISSED" });
  expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:MISSED", "assistant:ANSWER"]);
});

it("saves an answer as soon as it is finished", async () => {
  await harness.run(async ({ say }) => {
    await say("ANSWER");
    await vi.waitFor(
      async () => expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:ANSWER"]),
      patience,
    );
  });
  expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:ANSWER"]);
  expect(await harness.modelTexts()).toEqual(["ANSWER"]);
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

it("gives the model each answer once when a turn has two", async () => {
  await harness.run(async ({ say }) => {
    await say("FIRST");
    await say("SECOND");
  });
  expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:FIRST", "assistant:SECOND"]);
  expect(await harness.modelTexts()).toEqual(["FIRST", "SECOND"]);
});

it("does not send a finished turn to the same remote session again", async () => {
  await harness.run(async ({ say, tool }) => {
    await say("ANSWER");
    await tool("t1");
  });
  expect(
    buildAgentsApiHistoryContext(await harness.modelMessages(), "session-fixture", 1_000),
  ).toBe("");
});

it("saves a progress note as an unfinished reply", async () => {
  await harness.run(async ({ note, say }) => {
    await note("NOTE");
    await say("ANSWER");
  });
  expect((await harness.messages())[1]).toMatchObject({
    content: [{ type: "text", text: "NOTE" }],
    stopReason: "toolUse",
  });
});

it.each([
  { name: "only the call", saved: "call" },
  { name: "the call and its result", saved: "both" },
])("saves a Gateway tool once when a restart had saved $name", async ({ saved }) => {
  const call = {
    type: "function_call" as const,
    turn_id: "turn-1",
    call_id: "call-1",
    name: "lookup",
    arguments: { id: 1 },
  };
  const params = createAttemptParams({});
  const history = (runId: string) =>
    createSessionTurnHistory({
      agentId: "main",
      sessionId: "turn-history",
      sessionKey: "agent:main:turn-history",
      storePath: resolveStorePath(undefined, { agentId: "main" }),
      runId,
    });
  const record = async (runId: string) =>
    await recordAgentsApiToolTranscript(
      params,
      history(runId),
      call,
      { content: [{ type: "text", text: "found" }], details: {} },
      false,
      () => {},
    );
  if (saved === "both") {
    await record("run-before");
  } else {
    await history("run-before").append([
      {
        ...createAgentHarnessToolCallMessage(
          { api: "openai-agents", provider: "openai", modelId: params.model.id },
          { id: call.call_id, name: call.name, arguments: call.arguments },
          1,
        ),
        idempotencyKey: "agentsapi:tool:turn-1:call-1:call",
      },
    ]);
  }
  await record("run-after");
  expect(await harness.rows()).toEqual(["call:1", "result:1"]);
});

it("saves the final answer as a finished reply, once", async () => {
  await harness.run(async ({ note, tool, finish }) => {
    await note("NOTE");
    await tool("t1");
    await finish("ANSWER");
  });
  const answer = (await harness.messages()).find(({ role }, index, all) => {
    return role === "assistant" && all[index - 1]?.role === "toolResult";
  });
  expect(answer).toMatchObject({
    content: [{ type: "text", text: "ANSWER" }],
    stopReason: "stop",
  });
  expect(answer).not.toHaveProperty("openclawStreamFallback");
  expect(await harness.rows()).toEqual([
    "user:PROMPT",
    "assistant:NOTE",
    "call:1",
    "result:1",
    "assistant:ANSWER",
  ]);
  expect(await harness.modelTexts()).toEqual(["NOTE", "ANSWER"]);
});

it("does not save an answer that was cut off as a finished reply", async () => {
  await harness.run(async ({ cutOff }) => await cutOff("HALF AN ANS"));
  expect((await harness.messages())[1]).toMatchObject({
    content: [{ type: "text", text: "HALF AN ANS" }],
    stopReason: "toolUse",
  });
});

it("keeps the last finished answer when the turn fails", async () => {
  const result = await harness.run(async ({ say, fail }) => {
    await say("ANSWER");
    fail();
  });
  expect(result.terminal.kind).toBe("failed");
  expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:ANSWER"]);
});
