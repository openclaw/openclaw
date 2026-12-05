/**
 * node --expose-gc --import ./scripts/tsx.mjs scripts/perf/attempt-history-replay-measure.ts
 *   --api openai-responses [--baseline-dir <git-show tree> [--baseline-owner <path>]]
 *   [--rotate-freeze-memo] [--wire [--wire-dir <dir>] | --allocation]
 * Five interleaved A1/A2/B rounds. The timed path starts with hydrated rows and
 * stops before provider serialization. --wire runs the real request builders without I/O.
 * Pass --fixture-db <disposable synthetic clone> --workspace <synthetic workspace>
 * with --seed once to persist the workload, then hydrate it on each fresh run.
 */
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Session, type HeapProfiler } from "node:inspector/promises";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { Context, Model } from "../../packages/llm-core/src/types.js";
import type { AgentMessage, StreamFn } from "../../src/agents/runtime/index.js";
import type { TranscriptPolicy } from "../../src/agents/transcript-policy.types.js";
import { startCollectedHeapSampling } from "../lib/heap-sampling.ts";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.ts";

const { values } = parseArgs({
  options: {
    api: { type: "string", default: "openai-responses" },
    "baseline-dir": { type: "string" },
    "baseline-owner": { type: "string", multiple: true },
    attempts: { type: "string", default: "32" },
    "fixture-db": { type: "string" },
    workspace: { type: "string" },
    seed: { type: "boolean", default: false },
    allocation: { type: "boolean", default: false },
    "rotate-freeze-memo": { type: "boolean", default: false },
    wire: { type: "boolean", default: false },
    "wire-dir": { type: "string" },
  },
});
assert(globalThis.gc, "--expose-gc required");
const stateDir = mkdtempSync(path.join(tmpdir(), "attempt-history-replay-"));
process.env.OPENCLAW_STATE_DIR = stateDir;
process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
process.on("exit", () => rmSync(stateDir, { recursive: true, force: true }));
const attempts = Number(values.attempts);
assert(Number.isSafeInteger(attempts) && attempts > 0);
const runner = "src/agents/embedded-agent-runner";
const replaced = (
  values["baseline-owner"] ?? [
    "src/agents/session-transcript-repair.ts",
    `${runner}/replay-history-sanitization.ts`,
    `${runner}/tool-result-projection-key.ts`,
    `${runner}/tool-result-truncation.ts`,
    `${runner}/run/attempt-history.ts`,
    `${runner}/run/attempt-llm-boundary.ts`,
    `${runner}/run/attempt-tool-call-replay-sanitization.ts`,
  ]
).map((file) =>
  registerPerfOwnerReplacement(
    new URL(`../../${file}`, import.meta.url).href,
    values["baseline-dir"] ? path.join(values["baseline-dir"], file) : undefined,
  ),
);
await import("../../src/agents/ai-transport-runtime-host.js");
const { prepareEmbeddedAttemptHistory } =
  await import("../../src/agents/embedded-agent-runner/run/attempt-history-prepare.js");
const { prepareEmbeddedAttemptPromptContext } =
  await import("../../src/agents/embedded-agent-runner/run/attempt-prompt-build.js");
const { createLlmBoundaryMessageNormalizer } =
  await import("../../src/agents/embedded-agent-runner/run/attempt-llm-boundary.js");
const { wrapStreamFnSanitizeMalformedToolCalls } =
  await import("../../src/agents/embedded-agent-runner/run/attempt-tool-call-replay-sanitization.js");
const { createToolResultPromptProjectionState } =
  await import("../../src/agents/embedded-agent-runner/session-prompt-state.js");
const { truncateOversizedToolResultsInMessages } =
  await import("../../src/agents/embedded-agent-runner/tool-result-truncation.js");
const { SessionManager } = await import("../../src/agents/sessions/session-manager.js");
const { SettingsManager } = await import("../../src/agents/sessions/settings-manager.js");
const { convertToLlm } = await import("../../src/agents/sessions/messages.js");
const { makeProviderModelFixture } =
  await import("../../src/agents/test-helpers/provider-model-fixture.js");
const { freezeTranscriptSnapshot } =
  await import("../../src/config/sessions/transcript-snapshot.js");
const { createStageTimingTracker } = await import("../../src/shared/stage-timing.js");
const { freezeTrustedJsonSnapshot } = await import("../../src/shared/immutable-data.js");
const { buildAnthropicRequest } =
  await import("../../packages/ai/src/transports/anthropic-messages.js");
const { buildOpenAIResponsesParams } =
  await import("../../packages/ai/src/transports/openai-responses-params-internal.js");
const { buildOpenAICompletionsRequest } =
  await import("../../packages/ai/src/transports/openai-completions-params.js");
assert(!values["baseline-dir"] || replaced.every((loaded) => loaded()), "Parent owners not loaded");

const api = values.api;
assert(api === "openai-responses" || api === "openai-completions" || api === "anthropic-messages");
const anthropic = api === "anthropic-messages";
const responses = api === "openai-responses";
const model = makeProviderModelFixture<typeof api>({
  api,
  provider: anthropic ? "anthropic" : "openai",
  id: anthropic ? "claude-sonnet-4-5" : "gpt-5",
  baseUrl: anthropic ? "https://api.anthropic.com" : "https://api.openai.com/v1",
  contextWindow: 256_000,
});
const policy: TranscriptPolicy = {
  sanitizeMode: "full",
  sanitizeToolCallIds: false,
  preserveNativeAnthropicToolUseIds: anthropic,
  repairToolUseResultPairing: true,
  preserveSignatures: anthropic,
  appendOnlyRuntimeContext: anthropic,
  dropThinkingBlocks: false,
  applyGoogleTurnOrdering: false,
  validateGeminiTurns: false,
  validateAnthropicTurns: anthropic,
  allowSyntheticToolResults: true,
};
const toolNames = new Set(["read"]);
const requestOptions = { sessionId: "synthetic", cacheRetention: "long" } as const;
const systemPrompt = "Synthetic replay benchmark";
const timestamp = 1_800_000_000_000;
const user = (content: string, index: number): AgentMessage => ({
  role: "user",
  content,
  timestamp: timestamp + index,
});
const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
const usage = { ...zeroUsage, input: 3, output: 1, totalTokens: 4 };
function fixture(turns: number, variant: string) {
  const messages: AgentMessage[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const id = (index: number) => `call_${variant === "repeated-id" ? 0 : turn}_${index}`;
    const assistant: Extract<AgentMessage, { role: "assistant" }> = {
      role: "assistant",
      content: Array.from({ length: 3 }, (_, index) => ({
        type: "toolCall",
        id: id(index),
        name: variant === "removed-tool" ? "removed_read" : "read",
        arguments: { path: `src/synthetic-${turn}-${index}.ts` },
      })),
      api,
      provider: model.provider,
      model: model.id,
      usage: { ...usage, cost: { ...model.cost, total: 0 } },
      stopReason: "toolUse",
      timestamp: timestamp + turn * 5 + 1,
    };
    if (variant === "malformed-input" && turn === 0) {
      assistant.content.push({ type: "toolCall", id: "call_invalid", name: "?", arguments: {} });
    }
    messages.push(user(`Read synthetic file ${turn}`, turn * 5), assistant);
    for (let index = 0; index < 3; index++) {
      messages.push({
        role: "toolResult",
        toolCallId: variant === "orphan" && turn === 0 && index === 0 ? "call_orphan" : id(index),
        toolName: "read",
        content: [
          {
            type: "text",
            text: `Synthetic output ${turn}/${index} `.padEnd(
              variant === "oversized" ? 192 * 1024 : 8192,
              "x",
            ),
          },
        ],
        details: {
          matches: Array.from({ length: 24 }, (_, line) => ({ line, text: "synthetic" })),
        },
        isError: false,
        timestamp: timestamp + turn * 5 + 2 + index,
      });
    }
    if (variant === "compaction" && turn === 0) {
      messages.push({
        role: "compactionSummary",
        summary: "Compacted synthetic context",
        tokensBefore: 10_000,
        timestamp: timestamp + 4,
      });
    }
    if (variant === "usage" && turn === 0) {
      const reply = {
        ...assistant,
        content: [{ type: "text" as const, text: "Saved answer" }],
        stopReason: "stop" as const,
      };
      const legacy = { ...reply };
      Reflect.set(legacy, "usage", { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 });
      messages.push(
        reply,
        { ...reply, usage: { ...zeroUsage, cost: assistant.usage.cost } },
        {
          ...reply,
          usage: {
            ...zeroUsage,
            contextUsage: { state: "unavailable" },
            cost: assistant.usage.cost,
          },
        },
        legacy,
      );
    }
  }
  freezeTranscriptSnapshot({
    events: messages.map((message) => ({ type: "message", message })),
    version: { generation: "synthetic", rawSeq: messages.length, updatedAt: timestamp },
  });
  return messages;
}

async function loadFixture() {
  const storePath = values["fixture-db"];
  if (!storePath) {
    assert(!values.seed, "--seed needs a disposable --fixture-db");
    return fixture(340, "canonical");
  }
  const workspace = values.workspace;
  assert(workspace && path.isAbsolute(storePath) && path.isAbsolute(workspace));
  const { createOpenClawTestState } = await import("../../src/test-utils/openclaw-test-state.js");
  const { setRuntimeConfigSnapshot } = await import("../../src/config/runtime-snapshot.js");
  const state = await createOpenClawTestState({
    label: "attempt-history-replay",
    scenario: "minimal",
  });
  const config = { session: { maintenance: { maxDiskBytes: 100 * 1024 ** 3 } } };
  const sessionId = "fixture-attempt-history-replay";
  const target = { agentId: "main", sessionId, sessionKey: `agent:main:${sessionId}`, storePath };
  try {
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config);
    if (values.seed) {
      const { upsertSessionEntryCore } =
        await import("../../src/config/sessions/session-accessor.js");
      const { replaceTranscriptEvents } =
        await import("../../src/config/sessions/session-accessor.sqlite-transcript-write.test-support.js");
      const { reconcileSessionTranscriptIndexInTransaction } =
        await import("../../src/config/sessions/session-transcript-index.js");
      const { runOpenClawAgentWriteTransaction } =
        await import("../../src/state/openclaw-agent-db.js");
      await upsertSessionEntryCore(target, { sessionId, updatedAt: timestamp });
      const time = new Date(timestamp).toISOString();
      await replaceTranscriptEvents(target, [
        { type: "session", version: 4, id: sessionId, cwd: workspace, timestamp: time },
        ...fixture(340, "canonical").map((message, index) => ({
          type: "message",
          id: `row-${index}`,
          parentId: index ? `row-${index - 1}` : null,
          timestamp: time,
          message,
        })),
      ]);
      runOpenClawAgentWriteTransaction(
        ({ db }) => reconcileSessionTranscriptIndexInTransaction(db, sessionId),
        { agentId: target.agentId, path: storePath },
      );
      return [];
    }
    const { withSelectedTranscriptReader } =
      await import("../../src/agents/sessions/session-manager-reader.test-support.js");
    const sessionContext =
      await import("../../src/agents/sessions/session-manager-current-turn.js");
    return await withSelectedTranscriptReader(target, async () => {
      const manager = await SessionManager.openAsync(target, workspace, {
        maxEvents: 2048,
        maxBytes: 32 * 1024 ** 2,
      });
      const { messages } = await manager[sessionContext.sessionManagerReadInitialContext]();
      assert.equal(messages.length, 1700, "Expected the entire selected fixture history");
      assert(messages.every(Object.isFrozen), "Expected sealed hydrated messages");
      return messages;
    });
  } finally {
    await state.cleanup();
  }
}

function createPipeline(history: AgentMessage[]) {
  const manager = SessionManager.inMemory();
  const contextState = createToolResultPromptProjectionState();
  const settingsManager = SettingsManager.inMemory();
  const agent = { state: { messages: history } };
  const runtimeUser = user("Continue the synthetic work", 10_000);
  const transcriptMessage = user("Continue the synthetic work", 10_000);
  const userTranscriptContexts = [{ runtimeMessage: runtimeUser, transcriptMessage }];
  const attempt = {
    model,
    modelId: model.id,
    provider: model.provider,
    sessionId: "synthetic",
    sessionPersistence: "detached" as const,
    contextTokenBudget: model.contextWindow,
  };
  const input = {
    attempt,
    prepared: {
      sessionRuntime: {
        agentSession: {
          activeSession: {
            agent,
            get messages() {
              return agent.state.messages;
            },
          },
          settingsManager,
        },
        boundary: {},
        isOpenAIResponsesApi: responses,
        sessionManager: manager,
        toolResultPromptProjectionState: contextState,
        transcriptPolicy: policy,
        state: { systemPromptText: systemPrompt },
        transport: { compactionReplayEnabled: true },
      },
      toolCatalog: {
        toolSearchRunPlan: { capabilityToolNames: toolNames, replayAllowedToolNames: toolNames },
      },
    },
    setup: {
      sessionAgentId: "main",
      effectiveWorkspace: process.cwd(),
      prepStages: createStageTimingTracker(() => 0),
    },
  } as Parameters<typeof prepareEmbeddedAttemptHistory>[0];
  const samples: Record<string, number[]> = {};
  const stamp = (stage: string, started: NodeJS.CpuUsage) => {
    const elapsed = process.threadCpuUsage(started);
    (samples[stage] ??= []).push((elapsed.user + elapsed.system) / 1000);
  };
  return {
    samples,
    run: async () => {
      agent.state.messages = history;
      const started = process.threadCpuUsage();
      await prepareEmbeddedAttemptHistory(input, () => {});
      stamp("history", started);
      const promptStarted = process.threadCpuUsage();
      const prompt = await prepareEmbeddedAttemptPromptContext({
        attempt: { ...attempt, operation: "settled-tool-finalization" },
        sessionVersion: 4,
        appendOnlyRuntimeContext: policy.appendOnlyRuntimeContext,
        capabilityToolNames: toolNames,
        boundaryTimezone: "UTC",
        includeBoundaryTimestamp: true,
        isRawModelRun: false,
        messages: agent.state.messages,
        preparedUserTurnMessage: transcriptMessage,
        prompt: {
          effectivePrompt: "Continue the synthetic work",
          effectiveTranscriptPrompt: "Continue the synthetic work",
        },
        replaceSessionMessages: (messages) => {
          agent.state.messages = messages;
        },
        sessionAgentId: "main",
        systemPromptText: systemPrompt,
        toolResultPromptProjectionState: contextState,
      });
      const projected = truncateOversizedToolResultsInMessages(
        agent.state.messages,
        prompt.contextTokenBudget,
        prompt.promptToolResultMaxChars,
        prompt.promptToolResultAggregateMaxChars,
        contextState,
      );
      stamp("prompt", promptStarted);
      const boundaryStarted = process.threadCpuUsage();
      const normalize = createLlmBoundaryMessageNormalizer({ timezone: "UTC" });
      const messages = convertToLlm(
        normalize([...projected.messages, runtimeUser], {
          sessionVersion: 4,
          appendOnlyRuntimeContext: policy.appendOnlyRuntimeContext,
          userTranscriptContexts,
          currentUserTimestampOverride: prompt.currentUserTimestampOverride,
        }),
      );
      stamp("boundary", boundaryStarted);
      let forwarded: Context | undefined;
      const capture: StreamFn = (_model, context) => {
        forwarded = context;
        return undefined as never;
      };
      const streamStarted = process.threadCpuUsage();
      void wrapStreamFnSanitizeMalformedToolCalls(
        capture,
        toolNames,
        policy,
        model.provider,
      )(model, { systemPrompt, messages });
      stamp("stream", streamStarted);
      stamp("total", started);
      assert(forwarded);
      return forwarded;
    },
  };
}

async function request(context: Context) {
  if (api === "openai-responses") {
    return buildOpenAIResponsesParams(model, context, requestOptions);
  }
  if (api === "openai-completions") {
    return buildOpenAICompletionsRequest(
      model as Model<"openai-completions">,
      context,
      requestOptions,
      { mode: "managed" },
    );
  }
  return buildAnthropicRequest(
    model as Model<"anthropic-messages">,
    context,
    requestOptions,
    "transport",
    false,
    false,
  );
}

function sampledAllocation(
  node: HeapProfiler.SamplingHeapProfileNode,
  withinHistory = false,
): { total: number; history: number } {
  if (node.callFrame.functionName === "rotateFreezeMemo") {
    return { total: 0, history: 0 };
  }
  const history = withinHistory || node.callFrame.functionName === "prepareEmbeddedAttemptHistory";
  return node.children.reduce(
    (sum, child) => {
      const sampled = sampledAllocation(child, history);
      sum.total += sampled.total;
      sum.history += sampled.history;
      return sum;
    },
    { total: node.selfSize, history: history ? node.selfSize : 0 },
  );
}

if (values.seed) {
  await loadFixture();
} else if (values.wire) {
  const wireDir = values["wire-dir"];
  if (wireDir) {
    mkdirSync(wireDir, { recursive: true });
  }
  for (const variant of [
    "canonical",
    "orphan",
    "repeated-id",
    "removed-tool",
    "malformed-input",
    "oversized",
    "usage",
    "compaction",
  ]) {
    const pipeline = createPipeline(fixture(6, variant));
    const bodies = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      bodies.push(JSON.stringify(await request(await pipeline.run())));
    }
    assert.equal(bodies[0], bodies[1]);
    assert.equal(bodies[1], bodies[2]);
    if (wireDir) {
      writeFileSync(path.join(wireDir, `${api}-${variant}.json`), bodies[0]!);
    }
    console.log(
      JSON.stringify({
        api,
        variant,
        digest: hash("sha256", bodies[0]!),
        bytes: bodies[0]!.length,
      }),
    );
  }
} else {
  const history = await loadFixture();
  const pipeline = createPipeline(history);
  const first = await pipeline.run();
  const firstCpuMs = pipeline.samples.total![0];
  const digest = hash("sha256", JSON.stringify(await request(first)));
  for (let i = 0; i < 8; i++) {
    await pipeline.run();
  }
  for (const sample of Object.values(pipeline.samples)) {
    sample.length = 0;
  }
  // Two unrelated graphs each exceed the generic memo's limit. Alternate them
  // so the retained admission after each rotation cannot satisfy the next one.
  const churn = values["rotate-freeze-memo"]
    ? Array.from({ length: 2 }, () => Array.from({ length: 300_000 }, () => ({})))
    : [];
  function rotateFreezeMemo(i: number) {
    freezeTrustedJsonSnapshot(churn[i % churn.length]);
  }
  globalThis.gc();
  const inspector = new Session();
  if (values.allocation) {
    await startCollectedHeapSampling(inspector, 16384);
  }
  const times = [];
  let result = first;
  for (let i = 0; i < attempts; i++) {
    if (churn.length) {
      rotateFreezeMemo(i);
    }
    const started = performance.now();
    result = await pipeline.run();
    times.push(performance.now() - started);
  }
  const allocation = values.allocation
    ? sampledAllocation((await inspector.post("HeapProfiler.stopSampling")).profile.head)
    : undefined;
  if (values.allocation) {
    inspector.disconnect();
  }
  assert.equal(hash("sha256", JSON.stringify(await request(result))), digest);
  console.log(
    JSON.stringify({
      api,
      attempts,
      digest,
      messages: history.length,
      load: loadavg(),
      firstCpuMs,
      times,
      cpuMs: pipeline.samples,
      allocationBytes: allocation?.total,
      historyAllocationBytes: allocation?.history,
    }),
  );
}
