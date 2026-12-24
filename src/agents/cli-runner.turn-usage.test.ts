import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import { resolveSettledSessionGoalTokens } from "../config/sessions/goals-transitions.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { parseCliOutput } from "./cli-output.js";
import { createClaudeBackend, joinJsonlFrames } from "./cli-output.test-helpers.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext, requireRecord } from "./cli-runner.test-helpers.js";
import { readClaudeChildUsage } from "./cli-runner/claude-child-usage.js";
import { buildCliAssistantTranscriptUsage } from "./cli-runner/cli-run-transcript.js";
import { resolveClaudeCliProjectDirForWorkspace } from "./command/claude-cli-project-dir.js";
import {
  persistCliTurnTranscript,
  resolveCliTranscriptReplyText,
} from "./command/transcript-persistence.js";

const { executePreparedCliRunMock } = vi.hoisted(() => ({
  executePreparedCliRunMock: vi.fn(),
}));

// mock-isolation: The test supplies parsed CLI output; no backend process may be spawned.
vi.mock("./cli-runner/execute.runtime.js", () => ({
  executePreparedCliRun: executePreparedCliRunMock,
}));

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cli-turn-usage-");

async function createTurn() {
  const root = sessionDirs.make();
  const sessionTarget = {
    agentId: "main",
    sessionId: "cli-turn-usage-session",
    sessionKey: "agent:main:cli-turn-usage",
    storePath: path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({
    ...sessionTarget,
    entry: { sessionId: sessionTarget.sessionId, updatedAt: Date.now() },
  });
  const context = buildPreparedCliRunContext({
    sessionTarget,
    workspaceDir: root,
    runId: "run-claude-turn-usage",
  });
  Object.assign(context.params, {
    config: {},
    storePath: sessionTarget.storePath,
    persistAssistantTranscript: true,
  });

  const messages = async () =>
    (await loadTranscriptEvents(sessionTarget)).flatMap((event) =>
      typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
    );
  const persistFallback = (result: Awaited<ReturnType<typeof runPreparedCliAgent>>) =>
    persistCliTurnTranscript({
      ...sessionTarget,
      sessionAgentId: "main",
      sessionEntry: undefined,
      sessionCwd: context.workspaceDir,
      config: {},
      runId: context.params.runId,
      body: "",
      result,
    });
  return { context, sessionTarget, messages, persistFallback };
}

const measured = {
  usage: { input: 2, output: 1, cacheRead: 27_376 },
  diagnosticUsage: { input: 6, output: 77, cacheRead: 54_631 },
};

it.each(["interim", "final"] as const)(
  "settles only a complete total-only query result: %s",
  async (kind) => {
    const { context } = await createTurn();
    const output = parseCliOutput({
      backend: createClaudeBackend("claude"),
      providerId: "claude-cli",
      outputMode: "jsonl",
      raw: joinJsonlFrames(
        {
          type: "assistant",
          message: {
            id: "one",
            role: "assistant",
            model: "claude",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "answer" }],
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        },
        {
          type: "result",
          result: "answer",
          usage: { total_tokens: 12 },
          openclaw_interim_result: kind === "interim",
        },
      ),
    });
    executePreparedCliRunMock.mockResolvedValue(output);
    const { meta } = await runPreparedCliAgent(context);
    expect(
      resolveSettledSessionGoalTokens(meta.agentMeta?.diagnosticUsage ?? meta.agentMeta?.usage),
    ).toBe(kind === "final" ? 12 : undefined);
  },
);

it("persists the terminal Claude turn usage for a multi-call turn", async () => {
  const { context, messages: readMessages } = await createTurn();
  executePreparedCliRunMock.mockResolvedValue({ text: "done", rawText: "done", ...measured });
  const result = await runPreparedCliAgent(context);

  expect(result.meta.agentMeta?.lastCallUsage).toMatchObject({ output: 1, cacheRead: 27_376 });
  const messages = await readMessages();
  expect(messages).toHaveLength(1);
  expect(requireRecord(messages[0], "assistant message").usage).toEqual({
    input: 6,
    output: 77,
    cacheRead: 54_631,
    cacheWrite: 0,
    totalTokens: 54_714,
    cost: {
      input: 0.000012,
      output: 0.00077,
      cacheRead: 0.0054631,
      cacheWrite: 0,
      total: expect.closeTo(0.0062451, 12),
    },
    contextUsage: { state: "available", promptTokens: 27_378, totalTokens: 27_379 },
  });
  expect(result.meta.agentMeta?.costUsd).toBeCloseTo(0.0062451, 12);
});

it.each(["empty", "room", "room-opt-out", "mirror", "receipt"] as const)(
  "accounts for a turn without claiming an assistant reply: %s",
  async (kind) => {
    const { context, persistFallback, messages } = await createTurn();
    const room = kind === "room" || kind === "room-opt-out";
    const delivered = kind === "receipt" || kind === "mirror";
    context.params.terminalReplyExpectation = "optional";
    if (room) {
      context.params.currentInboundEventKind = "room_event";
    }
    context.params.persistAssistantTranscript = kind !== "room-opt-out";
    if (delivered) {
      context.params.sourceReplyDeliveryMode = "message_tool_only";
    }
    executePreparedCliRunMock.mockResolvedValue({
      ...measured,
      text: kind === "empty" ? "" : "final text",
      sessionId: "native-session",
      resumeCheckpointId: "native-final",
      ...(kind === "receipt" ? { toolSummary: { calls: 1, tools: ["Agent"] } } : {}),
      ...(delivered
        ? { didSendViaMessagingTool: true, didDeliverSourceReplyViaMessageTool: true }
        : {}),
      ...(kind === "mirror"
        ? { messagingToolSourceReplyPayloads: [{ text: "delivered", sourceReplyFinal: false }] }
        : {}),
    });
    const result = await runPreparedCliAgent(context);
    if (kind === "room-opt-out") {
      expect(await messages()).toEqual([]);
      return;
    }
    const [accounting] = await messages();
    expect(accounting).toMatchObject({
      role: "assistant",
      content: [],
      display: false,
      idempotencyKey: `cli-usage:${context.params.runId}`,
      usage: {
        totalTokens: 54_714,
        cost: {
          total: expect.closeTo(0.0062451, 12),
          ...(kind === "receipt" ? { status: "partial" } : {}),
        },
        contextUsage: { state: "available", totalTokens: 27_379 },
      },
    });
    expect(accounting).not.toHaveProperty("__openclaw.externalId");
    if (kind === "empty") {
      await runPreparedCliAgent(context);
    }
    if (delivered) {
      await persistFallback(result);
    }
    if (kind === "receipt") {
      expect(await messages()).toEqual([
        accounting,
        expect.objectContaining({
          content: [{ type: "text", text: "final text" }],
          usage: expect.objectContaining({
            totalTokens: 0,
            cost: expect.objectContaining({ total: 0 }),
            contextUsage: { state: "available", promptTokens: 27_378, totalTokens: 27_379 },
          }),
        }),
      ]);
    } else {
      expect(await messages()).toEqual([accounting]);
    }
  },
);

it("records mirrored usage once when command fallback is the first accounting writer", async () => {
  const { context, sessionTarget, persistFallback, messages } = await createTurn();
  const { sessionId, sessionKey } = sessionTarget;
  const result = {
    payloads: [
      setReplyPayloadMetadata(
        { text: "Delivered." },
        { sourceReplyTranscriptMirror: { sessionKey } },
      ),
    ],
    meta: {
      durationMs: 0,
      agentMeta: {
        sessionId,
        provider: context.params.provider,
        model: context.modelId,
        lastCallUsage: measured.usage,
        diagnosticUsage: measured.diagnosticUsage,
      },
    },
  };
  await persistFallback(result);
  await persistFallback(result);
  expect(await messages()).toMatchObject([
    { display: false, content: [], usage: { totalTokens: 54_714 } },
  ]);
});

it.each(["mirror", "receipt", "delivered-failure"] as const)(
  "honors an accounting write veto without changing the %s reply",
  async (kind) => {
    const { context, persistFallback, messages } = await createTurn();
    const deny = vi.fn(() => ({ block: true }));
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push({
      pluginId: "accounting-policy",
      hookName: "before_message_write",
      source: "test",
      handler: deny,
    });
    initializeGlobalHookRunner(registry);
    onTestFinished(resetGlobalHookRunner);

    context.params.sourceReplyDeliveryMode = "message_tool_only";
    context.params.terminalReplyExpectation = "optional";
    if (kind === "delivered-failure") {
      context.params.onSuccessfulAuthBinding = () => {
        throw new Error("Synthetic finalization failure");
      };
    }
    executePreparedCliRunMock.mockResolvedValue({
      ...measured,
      text: "Done.",
      didSendViaMessagingTool: true,
      didDeliverSourceReplyViaMessageTool: true,
      ...(kind !== "receipt"
        ? {
            messagingToolSourceReplyPayloads: [
              { text: "Here is the answer.", sourceReplyFinal: true },
            ],
          }
        : {}),
    });
    const result = await runPreparedCliAgent(context);
    await persistFallback(result);
    expect(deny).toHaveBeenCalledOnce();
    expect(await messages()).toEqual([]);
    expect(result.didDeliverSourceReplyViaMessageTool).toBe(true);
    expect(resolveCliTranscriptReplyText(result)).toBe("");
    if (kind === "receipt") {
      expect(result.meta.finalAssistantVisibleText).toBe("Done.");
    } else {
      expect(result.payloads?.map((payload) => payload.text)).toEqual(["Here is the answer."]);
    }
    if (kind === "delivered-failure") {
      expect(result.meta.error?.kind).toBe("incomplete_turn");
      expect(result.meta.providerStarted).toBe(true);
    }
  },
);

it.each([
  { name: "known subtotal", usage: { input: 1_000_000, cacheWrite: 10 }, total: 2 },
  { name: "no known price", usage: { cacheWrite: 10 }, total: undefined },
  { name: "missing child", usage: { input: 1_000_000 }, total: 2, childMissing: true },
])("hands the reply an incomplete cost for a turn with $name", async (turn) => {
  const { context, messages } = await createTurn();
  const model = {
    id: context.modelId,
    name: context.modelId,
    input: ["text" as const],
    reasoning: false,
    maxTokens: 64,
    contextWindow: 200000,
    cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, unpriced: ["cacheWrite" as const] },
  };
  context.params.config = {
    models: {
      providers: { "claude-cli": { baseUrl: "https://unused.invalid", models: [model] } },
    },
  };
  executePreparedCliRunMock.mockResolvedValue({
    text: "done",
    usage: turn.usage,
    diagnosticUsage: turn.usage,
    ...(turn.childMissing ? { toolSummary: { calls: 1, tools: ["Agent"] } } : {}),
  });
  const { meta } = await runPreparedCliAgent(context);
  const costStatus = turn.total === undefined ? "unavailable" : "partial";
  expect(meta.agentMeta?.usage).toMatchObject({ ...turn.usage, costStatus });
  expect(meta.agentMeta?.usage?.cost?.total).toBe(turn.total);
  expect(meta.agentMeta?.costUsd).toBeUndefined();
  expect((await messages()).at(-1)).toMatchObject({
    usage: { cost: { total: turn.total ?? 0, status: costStatus } },
  });
});

it("keeps partial parent usage unavailable after a foreground Agent call", async () => {
  const { context } = await createTurn();
  const usage = { input: 10, output: 1 };
  executePreparedCliRunMock.mockResolvedValue({
    text: "done",
    usage,
    diagnosticUsage: { ...usage, usageReport: { state: "unavailable" } },
    toolSummary: { calls: 1, tools: ["Agent"] },
  });
  const { meta } = await runPreparedCliAgent(context);
  const diagnostic = meta.agentMeta?.diagnosticUsage;
  expect(diagnostic).toMatchObject({ input: 10, output: 1, total: 11 });
  expect(resolveSettledSessionGoalTokens(diagnostic)).toBeUndefined();
});

it.each([
  ["complete", 36, 36],
  ["missing child", 36, undefined],
  ["unpriced child", 36, 36],
  ["skill config root", 36, 36],
  ["partial parent", 36, undefined],
  ["aggregate without context", 36, 36],
  ["missing parent", 24, undefined],
  ["measured zero", 0, 0],
] as const)(
  "counts only the current child invocation for Goal settlement: %s",
  async (scenario, subtotal, settledTokens) => {
    const { context } = await createTurn();
    const project = { workspaceDir: context.workspaceDir, configDir: context.workspaceDir };
    context.executionTarget = { kind: "plugin", execute: vi.fn() };
    const skillRoot = scenario === "skill config root";
    if (skillRoot) {
      vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
      context.preparedBackend.skillEnv = { CLAUDE_CONFIG_DIR: project.configDir };
    } else {
      context.preparedBackend.env = { CLAUDE_CONFIG_DIR: project.configDir };
    }
    const zero = scenario === "measured zero";
    const dir = path.join(resolveClaudeCliProjectDirForWorkspace(project), "native", "subagents");
    mkdirSync(dir, { recursive: true });
    const call = (id: string, parentUuid: string) => ({
      type: "assistant",
      uuid: id,
      parentUuid,
      requestId: id,
      message: {
        id,
        model: scenario === "unpriced child" ? "unpriced" : "child",
        stop_reason: "end_turn",
        usage: { input_tokens: zero ? 0 : 20, output_tokens: zero ? 0 : 4 },
      },
    });
    const rows = [
      { type: "user", uuid: "earlier", promptId: "old" },
      call("old-call", "earlier"),
      { type: "user", uuid: "now", promptId: "current" },
      call("new-call", "now"),
      call("new-call", "now"),
      { ...call("foreign-call", "now"), sessionId: "other", promptId: "current" },
    ];
    writeFileSync(
      path.join(dir, "agent-worker.jsonl"),
      rows
        .map((row) =>
          JSON.stringify({ agentId: "worker", sessionId: "native", isSidechain: true, ...row }),
        )
        .join("\n"),
    );
    const models = [context.modelId, "child"].map((id, i) => ({
      id,
      name: id,
      input: ["text" as const],
      reasoning: false,
      maxTokens: 64,
      contextWindow: 200000,
      cost: { input: i + 1, output: 5 * (i + 1), cacheRead: 0, cacheWrite: 0 },
    }));
    context.params.config = {
      models: { providers: { "claude-cli": { baseUrl: "https://unused.invalid", models } } },
    };
    const usage = zero
      ? { input: 0, output: 0, usageReport: { state: "available" } }
      : scenario === "missing parent"
        ? undefined
        : { input: 10, output: 2 };
    executePreparedCliRunMock.mockResolvedValue({
      text: "done",
      usage: zero || scenario === "aggregate without context" ? undefined : usage,
      diagnosticUsage:
        scenario === "partial parent" ? { ...usage, usageReport: { state: "unavailable" } } : usage,
      childRuns: {
        nativeSessionId: "native",
        runs: [["worker", "current"], ...(scenario === "missing child" ? [null] : [])],
      },
    });
    const { meta } = await runPreparedCliAgent(context);
    const diagnostic = meta.agentMeta?.diagnosticUsage;
    expect(diagnostic?.total).toBe(subtotal);
    expect(resolveSettledSessionGoalTokens(diagnostic)).toBe(settledTokens);
    if (scenario === "aggregate without context") {
      expect(meta.agentMeta?.lastCallUsage).toBeUndefined();
      expect(diagnostic).toMatchObject({ input: 30, output: 6, total: 36 });
    }
  },
);

it("prices only the current child invocation and retains the subtotal if another child is missing", async () => {
  const homeDir = sessionDirs.make();
  const project = { workspaceDir: homeDir, homeDir };
  const dir = path.join(resolveClaudeCliProjectDirForWorkspace(project), "native", "subagents");
  mkdirSync(dir, { recursive: true });
  const call = (id: string, parentUuid: string) => ({
    type: "assistant",
    uuid: id,
    parentUuid,
    requestId: id,
    message: {
      id,
      model: "child",
      stop_reason: "end_turn",
      usage: { input_tokens: 20, output_tokens: 4 },
    },
  });
  const rows = [
    { type: "user", uuid: "earlier", promptId: "old" },
    call("old-call", "earlier"),
    { type: "user", uuid: "now", promptId: "current" },
    call("new-call", "now"),
    call("new-call", "now"),
    { ...call("foreign-call", "now"), sessionId: "other", promptId: "current" },
  ];
  writeFileSync(
    path.join(dir, "agent-worker.jsonl"),
    rows
      .map((row) =>
        JSON.stringify({ agentId: "worker", sessionId: "native", isSidechain: true, ...row }),
      )
      .join("\n"),
  );
  const models = ["parent", "child"].map((id, i) => ({
    id,
    name: id,
    input: ["text" as const],
    reasoning: false,
    maxTokens: 64,
    contextWindow: 200000,
    cost: { input: i + 1, output: 5 * (i + 1), cacheRead: 0, cacheWrite: 0 },
  }));
  const runParams = {
    provider: "claude-cli",
    config: {
      models: { providers: { "claude-cli": { baseUrl: "https://unused.invalid", models } } },
    },
  };
  for (const missing of [false, true]) {
    const childUsage = await readClaudeChildUsage(
      { nativeSessionId: "native", runs: [["worker", "current"], ...(missing ? [null] : [])] },
      project,
    );
    const { usage, costUsd } = await buildCliAssistantTranscriptUsage({
      runParams,
      modelId: "parent",
      usage: { input: 10, output: 2 },
      turnUsage: { input: 10, output: 2 },
      childUsage,
    });
    expect(usage).toMatchObject({
      input: 30,
      output: 6,
      contextUsage: { state: "available", promptTokens: 10, totalTokens: 12 },
      cost: { total: expect.closeTo(0.0001, 12), status: missing ? "partial" : "complete" },
    });
    if (missing) {
      expect(costUsd).toBeUndefined();
    } else {
      expect(costUsd).toBeCloseTo(0.0001, 12);
    }
  }
});
