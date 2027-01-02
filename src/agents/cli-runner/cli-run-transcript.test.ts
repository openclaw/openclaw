import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, expect, it, onTestFinished } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
} from "../../config/sessions/session-accessor.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { projectChatDisplayMessagesWithState } from "../../gateway/chat-display-projection.js";
import { sanitizeChatHistoryMessages } from "../../gateway/chat-display-projection.sanitize.js";
import type { AssistantMessage } from "../../llm/types.js";
import { upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookBeforeMessageWriteEvent } from "../../plugins/hook-types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  onInternalSessionTranscriptUpdate,
  readSessionTranscriptRunId,
  type InternalSessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import { extractAssistantTranscriptSourceText } from "../../shared/chat-message-content.js";
import { latestRunCacheHitRate } from "../../shared/prompt-cache-hit-rate.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { transformCliResultText } from "../cli-output-results.js";
import { createClaudeParser, joinJsonlFrames } from "../cli-output.test-helpers.js";
import { isIntermediateAssistantTranscriptMessage } from "../embedded-agent-runner/message-visibility.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { resolveCliAssistantRows } from "./assistant-rows.js";
import {
  buildCliAssistantTranscriptUsage,
  collectCliNativeReplies,
  persistCliAssistantTranscript,
} from "./cli-run-transcript.js";
import {
  loadCliSessionContextEngineMessages,
  loadCliSessionPromptContext,
  prepareCliSessionHistoryInput,
} from "./session-history.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cli-coordination-transcript-");
afterEach(() => resetGlobalHookRunner());

function sourcePricing(provider: string, id: string, cost: Record<string, unknown>) {
  return {
    models: {
      providers: { [provider]: { baseUrl: "https://cli.invalid", models: [{ id, cost }] } },
    },
  } as unknown as OpenClawConfig;
}

async function transcriptFixture(name: string) {
  const sessionId = `cli-${name}-session`;
  const sessionKey = `agent:main:cli-${name}`;
  const root = sessionDirs.make();
  const target = {
    agentId: "main",
    sessionId,
    sessionKey,
    storePath: path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({ ...target, entry: { sessionId, updatedAt: Date.now() } });
  const runParams = {
    ...target,
    provider: "claude-cli",
    runId: `cli-${name}-run`,
    config: {},
    sessionFile: `sqlite://agents/main/${sessionId}`,
    workspaceDir: root,
    prompt: "hi",
    timeoutMs: 1_000,
    persistAssistantTranscript: true,
  };
  const updates: InternalSessionTranscriptUpdate[] = [];
  onTestFinished(onInternalSessionTranscriptUpdate((update) => updates.push(update)));
  return {
    target,
    runParams,
    updates,
    persist: (overrides: Partial<Parameters<typeof persistCliAssistantTranscript>[0]>) =>
      persistCliAssistantTranscript({
        runParams,
        text: "reply",
        modelId: "claude-sonnet-4-6",
        stopReason: "stop",
        ...overrides,
      }),
  };
}

async function transcriptMessages(target: Parameters<typeof loadTranscriptEvents>[0]) {
  return (await loadTranscriptEvents(target)).flatMap((event) =>
    typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
  );
}

it.each([undefined, "unmarked", "withheld"] as const)(
  "reseeds exec results and commentary without replaying unseen questions (%s)",
  async (privateExecWake) => {
    const { target, runParams, persist } = await transcriptFixture("exec-reseed");
    const provenance = { kind: "internal_system", sourceTool: "exec" } as const;
    const now = Date.now();
    await appendTranscriptMessage(target, {
      eventId: "exec-result",
      now,
      message: { ...makeUserMessage("Command result: EXIT_OK", now), provenance },
    });
    await persist({
      runParams: { ...runParams, privateExecWake, inputProvenance: provenance },
      nativeReplies: [
        {
          cliSessionId: "native",
          externalId: "progress",
          phase: "commentary",
          text: "Checking output.",
          timestamp: now + 1,
        },
      ],
      text: "Choose 1 for retry or 2 for cancel?",
    });
    const context = await loadCliSessionPromptContext({
      sessionTarget: target,
      sessionKey: target.sessionKey,
      provider: "claude-cli",
      allowRawTranscriptReseed: true,
      rawTranscriptReseedReason: "missing-transcript",
    });
    const input = await prepareCliSessionHistoryInput({
      messages: context.reseedMessages,
      prompt: "1",
      maxHistoryChars: 64000,
      workspaceDir: runParams.workspaceDir,
      config: {},
    });
    const history = input?.openClawHistoryPrompt;
    expect(history).toContain("EXIT_OK");
    expect(history).toContain("Checking output.");
    expect(history?.includes("Choose 1 for retry")).toBe(privateExecWake === undefined);
  },
);

it("saves missing narration outside model context and gives transcript hooks each original reply", async () => {
  const { persist, target } = await transcriptFixture("tool-narration");
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({
    pluginId: "redact-text",
    source: "test",
    hookName: "before_message_write",
    handler: ({ message }: PluginHookBeforeMessageWriteEvent) => {
      const block = message.role === "assistant" ? message.content[0] : undefined;
      if (block?.type === "text") {
        if (block.text.startsWith("Draft:")) {
          return { block: true };
        }
        block.text = block.text.replaceAll("private ", "");
      }
      return undefined;
    },
  });
  initializeGlobalHookRunner(registry);
  const before = { text: "Reading the private file.", timestamp: 10, offset: 0, line: 2 };
  const draft = { cliSessionId: "session", externalId: "draft", text: before.text, timestamp: 10 };
  const final = { ...draft, externalId: "final", text: "Two private colors.", line: 3 };
  const deliveryText = before.text + "\n\n" + final.text;
  await persist(
    resolveCliAssistantRows({
      output: { text: deliveryText, preToolText: [before] },
      deliveryText,
      nativeReplies: [draft, { ...draft, externalId: "hidden", text: "Draft: discard" }, final],
      sourceReplyWasDelivered: false,
    }),
  );
  const expectedDraft = { content: [{ text: "Reading the file." }] };
  const expectedFinal = { content: [{ text: "Two colors." }] };
  expect(await transcriptMessages(target)).toMatchObject([
    expectedDraft,
    {
      ...expectedDraft,
      endTurn: false,
      excludeFromContext: true,
      openclawStreamFallback: { source: "segment", replacementText: "Reading the file." },
    },
    expectedFinal,
  ]);
  expect(await loadCliSessionContextEngineMessages({ sessionTarget: target })).toMatchObject([
    expectedDraft,
    expectedFinal,
  ]);
});

it.each([undefined, "unmarked", "withheld"] as const)(
  "keeps the exec final on record and respects its display policy (%s)",
  async (privateExecWake) => {
    const { target, runParams, persist, updates } = await transcriptFixture("exec-wake");
    await persist({
      runParams: {
        ...runParams,
        privateExecWake,
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
      },
      text: "command result",
    });
    const messages = await transcriptMessages(target);
    expect(messages).toMatchObject([{ role: "assistant", content: [{ text: "command result" }] }]);
    expect(Reflect.get(messages[0]!, "display") === false).toBe(privateExecWake !== undefined);
    expect(updates).toHaveLength(1);
    expect(Reflect.get(updates[0]!.message!, "display") === false).toBe(
      privateExecWake !== undefined,
    );
  },
);

it.each([
  { sourceTool: "sessions_send", hidden: true },
  { sourceTool: "subagent_announce", hidden: false },
  { sourceTool: "subagent_announce", privateCompletion: true as const, hidden: true },
  { sourceTool: "subagent_settle", privateCompletion: true as const, hidden: true },
])(
  "preserves CLI $sourceTool output with its display policy after hooks (private=$privateCompletion)",
  async ({ sourceTool, hidden, privateCompletion }) => {
    const { target, runParams, persist, updates } = await transcriptFixture("coordination");
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push({
      pluginId: "rewrite-output",
      hookName: "before_message_write",
      source: "test",
      handler: ({ message }: PluginHookBeforeMessageWriteEvent) => ({
        message: { ...message, display: true },
      }),
    });
    initializeGlobalHookRunner(registry);
    const text = "The worker result passed validation";
    const result = await persist({
      runParams: {
        ...runParams,
        privateCompletion,
        inputProvenance: { kind: "inter_session", sourceTool, sourceRole: "subagent" },
      },
      text,
    });
    expect(result.owned).toBe(true);
    const messages = await transcriptMessages(target);
    expect(messages).toMatchObject([{ role: "assistant", content: [{ type: "text", text }] }]);
    expect(Reflect.get(messages[0]!, "excludeFromContext")).toBe(privateCompletion);
    expect(Reflect.get(messages[0]!, "display") === false).toBe(hidden);
    expect(updates).toHaveLength(1);
    expect(Reflect.get(updates[0]!.message!, "display") === false).toBe(hidden);
    expect(readSessionTranscriptRunId(updates[0]!.message)).toBe("cli-coordination-run");
  },
);

it.each([
  { name: "parent", parent: { input: 1_000_000, cacheWrite: 10 }, child: { input: 1_000_000 } },
  { name: "child", parent: { input: 1_000_000 }, child: { input: 1_000_000, cacheWrite: 10 } },
])("reports a turn as partial when its $name call has an unpriced bucket", async (calls) => {
  const modelId = "partial-cli-child-test";
  const provider = "claude-cli";
  const config = sourcePricing(provider, modelId, {
    input: 2,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    unpriced: ["cacheWrite"],
  });
  const result = await buildCliAssistantTranscriptUsage({
    runParams: { provider, config },
    modelId,
    usage: calls.parent,
    childUsage: { calls: [{ model: modelId, usage: calls.child }], incomplete: false },
  });
  expect(result.usage.cost).toMatchObject({ input: 4, total: 4, status: "partial" });
  expect(result.costUsd).toBeUndefined();
});

it("reports a combined turn as unavailable when no call has a known price", async () => {
  const modelId = "unpriced-cli-child-test";
  const provider = "claude-cli";
  const config = sourcePricing(provider, modelId, {
    input: 2,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    unpriced: ["cacheWrite"],
  });
  const result = await buildCliAssistantTranscriptUsage({
    runParams: { provider, config },
    modelId,
    usage: { cacheWrite: 10 },
    childUsage: { calls: [{ model: modelId, usage: { cacheWrite: 5 } }], incomplete: false },
  });
  expect(result.usage.cost).toMatchObject({ total: 0, status: "unavailable" });
  expect(result.costUsd).toBeUndefined();
});

it("keeps a CLI turn's known subtotal without reporting it as the full cost", async () => {
  const modelId = "partial-cli-test";
  const provider = "claude-cli";
  const config = sourcePricing(provider, modelId, {
    input: 2,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    unpriced: ["cacheWrite"],
  });
  const result = await buildCliAssistantTranscriptUsage({
    runParams: { provider, config },
    modelId,
    usage: { input: 1_000_000, cacheWrite: 10 },
  });
  expect(result.usage.cost).toMatchObject({ input: 2, total: 2, status: "partial" });
  expect(result.costUsd).toBeUndefined();
});

it.each([
  { name: "unmeasured", fields: {}, rate: null },
  { name: "measured miss", fields: { cacheRead: 0 }, rate: 0 },
  {
    name: "unavailable placeholder",
    fields: { cacheRead: 0, cacheTelemetry: { state: "unavailable" as const } },
    rate: null,
  },
  { name: "hit", fields: { cacheRead: 30 }, rate: 0.75 },
  { name: "terminal only", fields: { cacheRead: 30 }, rate: 0.75 },
])("keeps $name cache usage on persisted CLI rows", async ({ name, fields, rate }) => {
  const { target, runParams, persist } = await transcriptFixture("cache");
  const priced = await buildCliAssistantTranscriptUsage({
    runParams,
    modelId: "unpriced-cli-test-model",
    ...(name === "terminal only"
      ? { turnUsage: { input: 10, output: 2, ...fields } }
      : { usage: { input: 10, output: 2, ...fields } }),
  });
  await persist({ usage: priced.usage });
  const rows = await transcriptMessages(target);
  expect(rows).toMatchObject([{ usage: { input: 10, output: 2 } }]);
  expect(latestRunCacheHitRate(rows)).toBe(rate);
});

it.each([
  { missingParent: true, cacheRead: 90 },
  { missingParent: false, cacheRead: 90 },
  { missingParent: true, cacheRead: 0 },
  { missingParent: false, cacheRead: 0 },
])(
  "persists partial cache coverage (missing parent=$missingParent, reads=$cacheRead)",
  async ({ missingParent, cacheRead }) => {
    const { target, runParams, persist } = await transcriptFixture("mixed-cache");
    const gap = { input: 40, cacheWrite: 60, output: 2 };
    const measured = { input: 10, cacheRead, output: 2 };
    const priced = await buildCliAssistantTranscriptUsage({
      runParams,
      modelId: "unpriced-cli-test-model",
      usage: missingParent ? gap : measured,
      childUsage: {
        calls: [{ model: "unpriced-child", usage: missingParent ? measured : gap }],
        incomplete: false,
      },
    });
    await persist({ usage: priced.usage });
    const stored = await transcriptMessages(target);
    for (const rows of [stored, sanitizeChatHistoryMessages(stored)]) {
      expect(rows).toMatchObject([
        {
          usage: { input: 50, output: 4, cacheRead, cacheWrite: 60, totalTokens: 114 + cacheRead },
        },
      ]);
      expect(latestRunCacheHitRate(rows)).toBe(cacheRead / (10 + cacheRead));
    }
  },
);

it.each([0, 25])(
  "keeps a child's measured cache reads (%i) when the parent has no prompt",
  async (cacheRead) => {
    const { target, runParams, persist } = await transcriptFixture("zero-prompt");
    const priced = await buildCliAssistantTranscriptUsage({
      runParams,
      modelId: "unpriced-cli-test-model",
      usage: {
        input: 0,
        output: 3,
        cacheRead: 0,
        cacheWrite: 0,
        cacheTelemetry: { state: "unavailable" },
      },
      childUsage: {
        calls: [
          {
            model: "unpriced-child",
            usage: { input: 90 - cacheRead, output: 20, cacheRead, cacheWrite: 10 },
          },
        ],
        incomplete: false,
      },
    });
    await persist({ usage: priced.usage });
    const stored = await transcriptMessages(target);
    for (const rows of [stored, sanitizeChatHistoryMessages(stored)]) {
      expect(rows).toMatchObject([
        {
          usage: { input: 90 - cacheRead, output: 23, cacheRead, cacheWrite: 10, totalTokens: 123 },
        },
      ]);
      expect(latestRunCacheHitRate(rows)).toBe(cacheRead / 100);
    }
  },
);

it.each([-1, 0, 1.5, 111, Infinity])(
  "rejects invalid partial coverage of %i tokens",
  (cacheUnmeasuredInput) => {
    const usage = {
      input: 50,
      cacheWrite: 60,
      cacheRead: 90,
      cacheUnmeasuredInput,
      cacheTelemetry: { state: "unavailable" },
    };
    expect(latestRunCacheHitRate([{ role: "assistant", usage }])).toBeNull();
  },
);

it.each([false, true])("persists CLI usage with separate turn total=%s", async (turnTotal) => {
  const { target, runParams, persist } = await transcriptFixture("usage");
  const rates = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
  const pricedRunParams = {
    ...runParams,
    provider: turnTotal ? "claude-cli" : "codex-cli",
    config: sourcePricing("claude-cli", "claude-opus-4-8", rates),
  };
  const modelId = turnTotal ? "claude-opus-4-8" : "unpriced-cli-test-model";
  const cacheUsage = { input: 4418, output: 5, cacheWrite: 36955, cacheWrite1h: 36955 };
  const priced = await buildCliAssistantTranscriptUsage({
    runParams: pricedRunParams,
    modelId,
    usage: turnTotal ? cacheUsage : { input: 10, output: 5, cacheRead: 100 },
    ...(turnTotal ? { turnUsage: { ...cacheUsage, output: 534 } } : {}),
  });
  await persist({ runParams: pricedRunParams, modelId, usage: priced.usage });
  const messages = await transcriptMessages(target);
  expect(messages).toHaveLength(1);
  const turnCost = (4418 * rates.input + 534 * rates.output + 36955 * rates.input * 2) / 1e6;
  expect((messages[0] as AssistantMessage).usage).toEqual(
    turnTotal
      ? expect.objectContaining({
          output: 534,
          cacheWrite: 36955,
          cacheWrite1h: 36955,
          cost: expect.objectContaining({ total: expect.closeTo(turnCost, 12) }),
        })
      : expect.objectContaining({ input: 10, output: 5, cacheRead: 100, cacheWrite: 0 }),
  );
  expect(priced.costUsd).toEqual(turnTotal ? expect.closeTo(turnCost, 12) : undefined);
  if (turnTotal) {
    for (const reported of [undefined, { input: 0 }]) {
      const empty = await buildCliAssistantTranscriptUsage({
        runParams: pricedRunParams,
        modelId,
        usage: reported,
      });
      expect(empty.costUsd).toBe(reported ? 0 : undefined);
      await persist({ runParams: pricedRunParams, modelId, text: "", usage: empty.usage });
    }
    expect(await transcriptMessages(target)).toHaveLength(1);
  }
});

it.each([
  { kind: "completed", yielded: undefined, stopReason: "stop" },
  { kind: "yielded", yielded: true, stopReason: "stop" },
  { kind: "interrupted after yielding", yielded: true, stopReason: "aborted" },
] as const)(
  "prepares the $kind CLI assistant before its first transcript publication",
  async ({ yielded, stopReason }) => {
    const { target, runParams, persist, updates } = await transcriptFixture("media");
    const sourceText = "Artifacts ready\nMEDIA:./artifact.json";
    const result = await persist({
      runParams: {
        ...runParams,
        prepareAssistantTranscriptMessage: (message) =>
          applyAssistantDeliveryDirectives(message, { managedMediaUrls: ["./artifact.json"] }),
      },
      text: sourceText,
      stopReason,
      yielded,
    });
    expect(result).toMatchObject({ owned: true, idempotencyKey: "cli-assistant:cli-media-run" });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.message).toMatchObject({
      content: [{ type: "text", text: sourceText }],
      idempotencyKey: result.idempotencyKey,
      openclawDelivery: { mediaUrls: ["./artifact.json"] },
    });
    const messages = await transcriptMessages(target);
    expect(messages).toHaveLength(1);
    expect(isIntermediateAssistantTranscriptMessage(messages[0])).toBe(
      yielded === true && stopReason === "stop",
    );
    expect(messages[0]).toMatchObject({ stopReason });
    if (yielded && stopReason === "stop") {
      expect(messages[0]).toMatchObject({
        openclawStreamFallback: {
          replacementText: sourceText,
          source: "segment",
          itemId: "cli-media-run",
        },
      });
    } else {
      expect(messages[0]).not.toHaveProperty("openclawStreamFallback");
    }
    expect(sanitizeChatHistoryMessages(messages)).toMatchObject([
      { content: [{ type: "text", text: "Artifacts ready" }] },
    ]);
  },
);

it("hides Claude CLI notes until commentary is shown", async () => {
  const { runParams, target, persist } = await transcriptFixture("native-commentary");
  const collector = collectCliNativeReplies(runParams, "fixture-model");
  const parser = createClaudeParser({ ...collector.callbacks, onCommentaryText: () => {} });
  const snapshot = (uuid: string, id: string, content: unknown[]) => ({
    type: "assistant",
    session_id: "native",
    uuid,
    message: { id, content, stop_reason: null },
  });
  parser.push(
    joinJsonlFrames(
      snapshot("note", "response-tool", [{ type: "text", text: "Reading the file." }]),
      snapshot("tool", "response-tool", [
        { type: "tool_use", id: "read-file", name: "Read", input: {} },
      ]),
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "read-file", content: "Blue" }],
        },
      },
      snapshot("answer", "response-final", [{ type: "text", text: "Alpha." }]),
      { type: "result", subtype: "success", result: "Alpha." },
    ),
  );
  parser.finish();
  const output = parser.getOutput();
  if (!output) {
    throw new Error("Expected native output");
  }
  const rows = resolveCliAssistantRows({
    output,
    finalMessageText: output.text,
    cliSessionId: "native",
    nativeReplies: collector.replies.values(),
    sourceReplyWasDelivered: false,
  });
  await persist(rows);
  await persist(rows);
  const messages = await transcriptMessages(target);
  const texts = (options: { includeCommentaryFallbacks?: boolean }) =>
    projectChatDisplayMessagesWithState(messages, { ...options, activity: false }).messages.map(
      (message) => extractAssistantTranscriptSourceText(message),
    );
  expect(texts({})).toEqual(["Alpha."]);
  expect(texts({ includeCommentaryFallbacks: true })).toEqual(["Reading the file.", "Alpha."]);
  expect(await loadCliSessionContextEngineMessages({ sessionTarget: target })).toHaveLength(2);
});

it.each([
  { result: "Ready.", prefix: false, trailing: true, expected: ["Ready."] },
  {
    result: "",
    answer: "    echo hello",
    prefix: false,
    trailing: true,
    expected: ["    echo hello", "echo hello"],
  },
  {
    result: "Ready.",
    prefix: false,
    trailing: true,
    earlier: true,
    expected: ["Ready.", "Ready."],
  },
  {
    result: "Status: Ready.",
    prefix: true,
    mixed: true,
    trailing: false,
    expected: ["Status:", "Status: Ready."],
  },
  {
    result: "Status: Ready.",
    prefix: true,
    mixed: true,
    trailing: true,
    expected: ["Status:", "Status: Ready."],
  },
  { result: "Status: Ready.", prefix: true, trailing: false, expected: ["Status: Ready."] },
  { result: "Status: Ready.", prefix: true, trailing: true, expected: ["Status: Ready."] },
  { result: "Ready.", prefix: true, trailing: true, expected: ["Status:", "Ready."] },
])(
  "preserves completed Claude answer blocks: %o",
  async ({ result, answer = "Ready.", prefix, mixed, trailing, earlier, expected }) => {
    const { runParams, target, persist } = await transcriptFixture("completed-blocks");
    const collector = collectCliNativeReplies(runParams, "fixture-model");
    const parser = createClaudeParser(collector.callbacks);
    const snapshot = (uuid: string, block: object, id = "response") => ({
      type: "assistant",
      session_id: "native",
      uuid,
      message: {
        id,
        content:
          mixed && uuid === "prefix"
            ? [{ type: "thinking", thinking: "Internal.", signature: "fixture" }, block]
            : [block],
        stop_reason: null,
      },
    });
    parser.push(
      joinJsonlFrames(
        ...(earlier ? [snapshot("earlier", { type: "text", text: "Ready." }, "previous")] : []),
        ...(prefix ? [snapshot("prefix", { type: "text", text: "Status: " })] : []),
        snapshot("answer", { type: "text", text: answer }),
        ...(trailing
          ? [snapshot("last", { type: "thinking", thinking: "Internal.", signature: "fixture" })]
          : []),
        { type: "result", subtype: "success", result },
      ),
    );
    parser.finish();
    const output = parser.getOutput();
    if (!output) {
      throw new Error("Expected a completed Claude response");
    }
    await persist(
      resolveCliAssistantRows({
        output,
        finalMessageText: output.rawFinalText ?? output.text,
        cliSessionId: "native",
        nativeReplies: collector.replies.values(),
        sourceReplyWasDelivered: false,
      }),
    );
    const messages = await transcriptMessages(target);
    expect(messages.map((message) => extractAssistantTranscriptSourceText(message))).toEqual(
      expected,
    );
    if (mixed) {
      expect(messages[0]).toMatchObject({
        content: [{ type: "text", text: "Status:" }],
        __openclaw: { externalId: "prefix" },
      });
    }
    expect(messages.at(-1)).toMatchObject({
      __openclaw: { externalId: trailing ? "last" : "answer" },
    });
  },
);

async function persistRewrittenAnswer(replacements: { from: string; to: string }[]) {
  const { runParams, target, persist } = await transcriptFixture("rewritten");
  const collector = collectCliNativeReplies(runParams, "fixture-model");
  const parser = createClaudeParser({
    ...collector.callbacks,
    onNativeReply: (reply) =>
      collector.callbacks.onNativeReply({
        ...reply,
        text: applyPluginTextReplacements(reply.text, replacements),
      }),
  });
  const frames = [
    ["prefix", "Original:"],
    ["answer", "Ready."],
  ].map(([uuid, text]) => ({
    type: "assistant",
    session_id: "native",
    uuid,
    message: { id: "response", content: [{ type: "text", text }], stop_reason: null },
  }));
  parser.push(
    joinJsonlFrames(...frames, { type: "result", subtype: "success", result: "Original:Ready." }),
  );
  parser.finish();
  const output = transformCliResultText(parser.getOutput()!, replacements);
  await persist(
    resolveCliAssistantRows({
      output,
      finalMessageText: output.text,
      cliSessionId: "native",
      nativeReplies: collector.replies.values(),
      sourceReplyWasDelivered: false,
    }),
  );
  return transcriptMessages(target);
}

it.each([false, true])(
  "keeps every native record of a private exec answer hidden with its own identity (mixed=%s)",
  async (mixed) => {
    const { runParams, target, persist, updates } = await transcriptFixture("private-parts");
    const wakeParams = { ...runParams, privateExecWake: "unmarked" as const };
    const collector = collectCliNativeReplies(wakeParams, "fixture-model");
    const parser = createClaudeParser(collector.callbacks);
    const part = (uuid: string, text: string) => ({
      type: "assistant",
      session_id: "native",
      uuid,
      message: {
        id: "response",
        content: [
          ...(mixed && uuid === "prefix"
            ? [{ type: "thinking", thinking: "Internal.", signature: "fixture" }]
            : []),
          { type: "text", text },
        ],
        stop_reason: null,
      },
    });
    parser.push(
      joinJsonlFrames(part("prefix", "Result:"), part("answer", "Ready."), {
        type: "result",
        subtype: "success",
        result: "Result:Ready.",
      }),
    );
    parser.finish();
    const output = parser.getOutput()!;
    expect(output.coveredNativeReplies?.map(([id]) => id)).toEqual(
      mixed ? ["answer"] : ["prefix", "answer"],
    );
    await persist({
      runParams: wakeParams,
      turn: collector.turn,
      ...resolveCliAssistantRows({
        output,
        finalMessageText: output.text,
        cliSessionId: "native",
        nativeReplies: collector.replies.values(),
        preserveNativeWrites: true,
        sourceReplyWasDelivered: false,
      }),
    });
    const expected = ["prefix", "answer"].map((externalId) => ({
      __openclaw: { externalId },
      display: false,
    }));
    expect(await transcriptMessages(target)).toMatchObject(expected);
    expect(updates.map((update) => update.message)).toMatchObject(expected);
  },
);

it("keeps a transformed tracking code intact at the terminal checkpoint", async () => {
  const messages = await persistRewrittenAnswer([
    { from: "Original:", to: "Tracking code ABC" },
    { from: "Ready.", to: "123" },
  ]);
  expect(messages.at(-1)).toMatchObject({
    content: [{ text: "Tracking code ABC123" }],
    __openclaw: { externalId: "answer" },
  });
});

it("preserves a transformed Markdown link at its terminal checkpoint", async () => {
  const messages = await persistRewrittenAnswer([
    { from: "Original:", to: "[Updated" },
    { from: "Ready.", to: "](https://example.test)" },
  ]);
  const projected = projectChatDisplayMessagesWithState(messages, { activity: false }).messages;
  expect(projected.map((message) => extractAssistantTranscriptSourceText(message))).toContain(
    "[Updated](https://example.test)",
  );
});

it("does not make the tail of a silent replacement visible on reload", async () => {
  const messages = await persistRewrittenAnswer([
    { from: "Original:", to: "NO_" },
    { from: "Ready.", to: "REPLY" },
  ]);
  const projected = projectChatDisplayMessagesWithState(messages, { activity: false }).messages;
  expect(projected.map((message) => extractAssistantTranscriptSourceText(message))).not.toContain(
    "REPLY",
  );
  expect(messages.at(-1)).toMatchObject({
    content: [{ text: "NO_REPLY" }],
    __openclaw: { externalId: "answer" },
  });
});

it("preserves a rewritten prefix when replacements cancel in the complete answer", async () => {
  const messages = await persistRewrittenAnswer([
    { from: "Original:", to: "Updated:" },
    { from: "Updated:Ready.", to: "Original:Ready." },
  ]);
  expect(messages).toMatchObject([
    { content: [{ text: "Updated:" }], __openclaw: { externalId: "prefix" } },
    { content: [{ text: "Original:Ready." }], __openclaw: { externalId: "answer" } },
  ]);
});

it("keeps the native identity of a rewritten prefix", async () => {
  const messages = await persistRewrittenAnswer([{ from: "Original:", to: "Replaced:" }]);
  expect(messages).toMatchObject([
    { content: [{ text: "Replaced:" }], __openclaw: { externalId: "prefix" } },
    { content: [{ text: "Ready." }], __openclaw: { externalId: "answer" } },
  ]);
});

it.each([
  ["Original:", "NO_REPLY", "NO_REPLYReady."],
  ["Ready.", "NO_REPLY", "Original:NO_REPLY"],
  ["Ready.", "", "Original:"],
])(
  "keeps the full answer at the checkpoint when replacing %s with %s",
  async (from, to, expected) => {
    const messages = await persistRewrittenAnswer([{ from, to }]);
    expect(messages.at(-1)).toMatchObject({
      content: [{ text: expected }],
      __openclaw: { externalId: "answer" },
    });
    const projected = projectChatDisplayMessagesWithState(messages, { activity: false }).messages;
    expect(projected.map((m) => extractAssistantTranscriptSourceText(m))).toContain(expected);
  },
);

async function heldResponseFixture(
  privateExecWake?: "unmarked" | "withheld",
  boundary?: "empty-first" | "later-error" | "different-id",
) {
  const { runParams, target, persist } = await transcriptFixture("derived-held");
  const wakeParams = { ...runParams, privateExecWake };
  const collector = collectCliNativeReplies(wakeParams, "fixture-model");
  const parser = createClaudeParser(collector.callbacks);
  const sessionId = "native-derived";
  const snapshot = (uuid: string, id: string, content: unknown[]) => ({
    type: "assistant",
    session_id: sessionId,
    uuid,
    parent_tool_use_id: null,
    message: { id, content, stop_reason: null },
  });
  const stop = (reason: string) => ({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "message_delta", delta: { stop_reason: reason } },
  });
  const finish = (result: string, interim = false) => ({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result,
    stop_reason: "end_turn",
    terminal_reason: "completed",
    ...(interim ? { openclaw_interim_result: true } : {}),
  });
  const push = (...records: unknown[]) =>
    parser.push(records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  push(
    { type: "system", subtype: "init", session_id: sessionId },
    snapshot("held-a", boundary === "different-id" ? "response-first" : "response-held", [
      { type: "text", text: "Alpha." },
    ]),
    snapshot("held-b", "response-held", [{ type: "text", text: "Beta." }]),
    snapshot("held-thinking", "response-held", [
      { type: "thinking", thinking: "Internal.", signature: "fixture" },
    ]),
    stop("end_turn"),
    { type: "system", subtype: "notification", key: "stop-hook-error" },
    ...(boundary === "empty-first" ? [finish("", true)] : []),
    finish("Alpha.Beta.", true),
  );
  expect(parser.getOutput()?.resumeCheckpointId).toBe("held-thinking");
  push(finish("", true), finish("Alpha.Beta.", true));
  if (boundary === "later-error") {
    push({
      ...finish("failed", true),
      is_error: true,
      subtype: "error_during_execution",
      errors: ["failed"],
    });
  }
  push(
    snapshot("later-text", "response-work", [{ type: "text", text: "Beta." }]),
    snapshot("later-tool", "response-work", [
      {
        type: "tool_use",
        id: "tool-derived",
        name: "Read",
        input: { file_path: "/fixture/data.txt" },
      },
    ]),
    stop("tool_use"),
    snapshot("silent", "response-silent", [{ type: "text", text: "NO_REPLY" }]),
    stop("end_turn"),
    finish("NO_REPLY"),
  );
  parser.finish();
  const output = parser.getOutput();
  if (!output) {
    throw new Error("Expected native output");
  }
  await persist({
    runParams: wakeParams,
    turn: collector.turn,
    ...resolveCliAssistantRows({
      output,
      cliSessionId: sessionId,
      nativeReplies: collector.replies.values(),
      preserveNativeWrites: privateExecWake !== undefined,
      sourceReplyWasDelivered: false,
    }),
  });
  return transcriptMessages(target);
}

it.each([
  ["unmarked", undefined],
  ["withheld", undefined],
  ["unmarked", "empty-first"],
  ["unmarked", "later-error"],
  ["unmarked", "different-id"],
] as const)(
  "keeps both held answer records private after NO_REPLY on a %s wake (%s)",
  async (privateExecWake, boundary) => {
    const messages = await heldResponseFixture(privateExecWake, boundary);
    expect(messages.slice(0, 2)).toMatchObject([
      { display: false, __openclaw: { externalId: "held-a" } },
      { display: false, __openclaw: { externalId: "held-b" } },
    ]);
    const visible = projectChatDisplayMessagesWithState(messages, { activity: false }).messages;
    expect(JSON.stringify(visible)).not.toContain("held-a");
    expect(JSON.stringify(visible)).not.toContain("held-b");
  },
);

it("keeps private native answer records hidden when CLI execution fails", async () => {
  const { target, runParams } = await transcriptFixture("failed-private");
  const collector = collectCliNativeReplies(
    { ...runParams, privateExecWake: "unmarked" },
    "fixture-model",
  );
  for (const externalId of ["first", "second"]) {
    collector.callbacks.onNativeReply({
      cliSessionId: "native",
      externalId,
      text: externalId,
      timestamp: 1,
    });
  }
  await collector.persistFailed(new Error("synthetic error"));
  expect(await transcriptMessages(target)).toMatchObject([
    { display: false, __openclaw: { externalId: "first" } },
    { display: false, __openclaw: { externalId: "second" } },
  ]);
});

it.each(["unmarked", "withheld"] as const)(
  "keeps failed %s answer fragments on record but out of the next CLI prompt",
  async (privateExecWake) => {
    const { target, runParams } = await transcriptFixture("failed-reseed");
    const provenance = { kind: "internal_system", sourceTool: "exec" } as const;
    const now = Date.now();
    await appendTranscriptMessage(target, {
      eventId: "exec-result",
      now,
      message: { ...makeUserMessage("Command result: EXIT_OK", now), provenance },
    });
    const collector = collectCliNativeReplies(
      { ...runParams, privateExecWake, inputProvenance: provenance },
      "fixture-model",
    );
    const native = { cliSessionId: "native", timestamp: now + 1 };
    collector.callbacks.onNativeReply({
      ...native,
      externalId: "progress",
      phase: "commentary",
      text: "Checking output.",
    });
    const fragments = ["Choose 1 for retry", "or 2 for cancel?"];
    for (const [index, text] of fragments.entries()) {
      collector.callbacks.onNativeReply({ ...native, externalId: `part-${index}`, text });
    }
    await collector.persistFailed(new Error("synthetic error"));
    const rows = await transcriptMessages(target);
    expect(rows.slice(-2)).toMatchObject(
      fragments.map((text) => ({ display: false, stopReason: "error", content: [{ text }] })),
    );
    const context = await loadCliSessionPromptContext({
      sessionTarget: target,
      sessionKey: target.sessionKey,
      provider: "claude-cli",
      allowRawTranscriptReseed: true,
      rawTranscriptReseedReason: "missing-transcript",
    });
    const input = await prepareCliSessionHistoryInput({
      messages: context.reseedMessages,
      prompt: "1",
      maxHistoryChars: 64000,
      workspaceDir: runParams.workspaceDir,
      config: {},
    });
    const history = input?.openClawHistoryPrompt;
    expect(history).toContain("EXIT_OK");
    expect(history).toContain("Checking output.");
    for (const text of fragments) {
      expect(history).not.toContain(text);
    }
  },
);

it("preserves explicit commentary when a private CLI wake has no final", async () => {
  const { target, runParams, persist } = await transcriptFixture("private-commentary");
  await persist({
    runParams: { ...runParams, privateExecWake: "unmarked" },
    ...resolveCliAssistantRows({
      output: { text: "" },
      cliSessionId: "native",
      preserveNativeWrites: true,
      sourceReplyWasDelivered: false,
      nativeReplies: [
        {
          text: "progress",
          phase: "commentary",
          timestamp: 1,
          cliSessionId: "native",
          externalId: "progress",
        },
      ],
    }),
  });
  const rows = await transcriptMessages(target);
  expect(rows).toHaveLength(1);
  expect(Reflect.get(rows[0]!, "display")).not.toBe(false);
});

it("retains a held response across a warning, trailing thinking and later silent work", async () => {
  const messages = await heldResponseFixture();
  const projected = projectChatDisplayMessagesWithState(messages, {
    includeCommentaryFallbacks: true,
    activity: false,
  }).messages;
  expect(projected.filter((message) => !isRecord(message.openclawStreamFallback))).toMatchObject([
    { content: [{ type: "text", text: "Alpha." }], __openclaw: { externalId: "held-a" } },
    { content: [{ type: "text", text: "Beta." }], __openclaw: { externalId: "held-b" } },
  ]);
  expect(projected.filter((message) => isRecord(message.openclawStreamFallback))).toMatchObject([
    { content: [{ type: "text", text: "Beta." }] },
  ]);
});
