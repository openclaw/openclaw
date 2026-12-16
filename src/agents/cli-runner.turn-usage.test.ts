/** Tests that a CLI turn's whole-turn usage reaches the persisted assistant transcript. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { upsertSessionEntry } from "../plugin-sdk/session-store-runtime.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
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

// The parser reports the last model call separately from the whole turn.
const measured = {
  usage: { input: 2, output: 1, cacheRead: 27_376 },
  diagnosticUsage: { input: 6, output: 77, cacheRead: 54_631 },
};

it("persists the terminal Claude turn usage for a multi-call turn", async () => {
  const { context, messages: readMessages } = await createTurn();
  executePreparedCliRunMock.mockResolvedValue({ text: "done", rawText: "done", ...measured });
  const result = await runPreparedCliAgent(context);

  // Live context metadata stays on the latest model call.
  expect(result.meta.agentMeta?.lastCallUsage).toMatchObject({ output: 1, cacheRead: 27_376 });
  const messages = await readMessages();
  expect(messages).toHaveLength(1);
  // Transcript counters account for the whole turn; the context marker keeps the last call.
  expect(requireRecord(messages[0], "assistant message").usage).toEqual({
    input: 6,
    output: 77,
    cacheRead: 54_631,
    cacheWrite: 0,
    totalTokens: 54_714,
    // The whole turn is priced once at the Sonnet API rate ($2/$10/$0.10 per M), via priceAs.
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
      // A child call without a local receipt retains the priced parent subtotal in diagnosticUsage.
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
    // The same selector feeds pending transcript repair after an independent user write fails.
    expect(resolveCliTranscriptReplyText(result)).toBe("");
    if (kind === "receipt") {
      expect(result.meta.finalAssistantVisibleText).toBe("Done.");
    } else {
      expect(result.payloads?.map((payload) => payload.text)).toEqual(["Here is the answer."]);
    }
    if (kind === "delivered-failure") {
      expect(result.meta.error?.kind).toBe("incomplete_turn");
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
    // Even a matching parent UUID, prompt and agent cannot authorize another native transcript.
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
