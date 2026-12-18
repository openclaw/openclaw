import { readFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, expect, it, onTestFinished } from "vitest";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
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
import { latestRunCacheHitRate } from "../../shared/prompt-cache-hit-rate.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createClaudeParser } from "../cli-output.test-helpers.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { isIntermediateAssistantTranscriptMessage } from "../embedded-agent-runner/message-visibility.js";
import { resolveCliAssistantRows } from "./assistant-identity.js";
import { buildCliRunResult } from "./cli-run-settlement.js";
import {
  buildCliAssistantTranscriptUsage,
  collectCliNativeReplies,
  persistCliAssistantTranscript,
} from "./cli-run-transcript.js";
import { loadCliSessionContextEngineMessages } from "./session-history.js";
import { prepareCliRunTerminalReply } from "./terminal-reply.js";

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
  const draft = {
    cliSessionId: "session",
    externalId: "draft",
    text: before.text,
    timestamp: 10,
    phase: "commentary" as const,
  };
  const final = {
    ...draft,
    externalId: "final",
    text: "Two private colors.",
    line: 3,
    phase: "final_answer" as const,
  };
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
    expect(Reflect.get(messages[0]!, "display") === false).toBe(hidden);
    expect(updates).toHaveLength(1);
    expect(Reflect.get(updates[0]!.message!, "display") === false).toBe(hidden);
    expect(readSessionTranscriptRunId(updates[0]!.message)).toBe("cli-coordination-run");
  },
);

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

it.each([
  ["2.1.352", "multi_tool"],
  ["2.1.348", "multi_final"],
  ["2.1.308", "final_only"],
  ["2.1.352", "stop_hook"],
  ["2.1.352", "tool_once_no_partials"],
  ["2.1.352", "multi_final_no_partials"],
  ["2.1.348", "multi_final_no_partials"],
  ["2.1.352", "trailing_thinking"],
  ["2.1.348", "trailing_thinking"],
  ["2.1.352", "stop_warning"],
])(
  "replays native lifecycle capture %s/%s without moving text between UUIDs",
  async (version, name) => {
    const { target, runParams, persist } = await transcriptFixture(`capture-${version}-${name}`);
    const wire = await readFile(
      new URL(`./test-fixtures/native-lifecycle/${version}-${name}.jsonl`, import.meta.url),
      "utf8",
    );
    const records = wire
      .trim()
      .split("\n")
      .map((line): Record<string, unknown> => JSON.parse(line));
    const observed = records.flatMap((record) => {
      const message = isRecord(record.message) ? record.message : undefined;
      const content = message && Array.isArray(message.content) ? message.content : [];
      const sourceText = content
        .flatMap((block: unknown) =>
          isRecord(block) && block.type === "text" && typeof block.text === "string"
            ? [block.text]
            : [],
        )
        .join("");
      const text = sourceText.trim();
      return record.type === "assistant" && text
        ? [{ externalId: record.uuid, text, sourceText, messageId: message?.id }]
        : [];
    });
    const expected = name === "stop_hook" ? observed.slice(1) : observed;
    const formatted: string[] = [];
    const collector = collectCliNativeReplies(runParams, "fixture-model", (text) => {
      formatted.push(text);
      return undefined;
    });
    const live: string[] = [];
    const parser = createClaudeParser({
      ...collector.callbacks,
      onAssistantDelta: ({ text }) => live.push(text),
    });
    const lastAssistant = records.findLast((record) => record.type === "assistant");
    const finalProviderId = isRecord(lastAssistant?.message) ? lastAssistant.message.id : undefined;
    const finalText = expected
      .filter((reply) => reply.messageId === finalProviderId)
      .map((reply) => reply.sourceText)
      .join("")
      .trim();
    const resultStart = wire.trimEnd().lastIndexOf("\n") + 1;
    parser.push(wire.slice(0, resultStart));
    if (name.endsWith("no_partials") || name === "trailing_thinking" || name === "stop_warning") {
      expect
        .soft(live.at(-1)?.trim())
        .toBe(
          name === "tool_once_no_partials"
            ? expected.map((reply) => reply.text).join("\n\n")
            : finalText,
        );
    }
    parser.push(wire.slice(resultStart));
    parser.finish();
    const output = parser.getOutput();
    expect(output).toBeTruthy();
    if (!output) {
      throw new Error("Expected native output");
    }
    const context = buildPreparedCliRunContext({ sessionTarget: target });
    const preparedReply = prepareCliRunTerminalReply(context, output);
    const delivered = buildCliRunResult({
      context,
      output,
      preparedReply,
      usedHistoryPrompt: false,
      userTurnHandled: true,
      sessionBindingDisabled: true,
      preparedContextAgentMeta: {},
    });
    expect.soft(preparedReply.finalMessageText).toBe(finalText);
    expect
      .soft(delivered.payloads?.map((payload) => payload.text).join("\n\n"))
      .toBe(live.at(-1)?.trim());
    const rows = resolveCliAssistantRows({
      output,
      finalMessageText: preparedReply.nativeFinalText,
      cliSessionId: output.sessionId,
      nativeReplies: collector.replies.values(),
      sourceReplyWasDelivered: false,
    });
    const receipt = await persist(rows);
    await persist(rows);
    const messages = await transcriptMessages(target);
    expect(messages).toHaveLength(expected.length);
    expect.soft(messages).toMatchObject(
      expected.map(({ externalId, text }) => ({
        content: [{ type: "text", text }],
        __openclaw: { importedFrom: "claude-cli", externalId },
      })),
    );
    expect(receipt.owned).toBe(true);
    expect(receipt.terminalAnchor).toBeDefined();
    expect(output.resumeCheckpointId).toBe(lastAssistant?.uuid);
    expect(formatted).toEqual(observed.map(({ text }) => text));
    const projected = projectChatDisplayMessagesWithState(messages, {
      includeCommentaryFallbacks: true,
      activity: false,
    }).messages;
    const commentaryCount = name === "multi_tool" ? 4 : name === "tool_once_no_partials" ? 1 : 0;
    expect(projected.filter((message) => isRecord(message.openclawStreamFallback))).toHaveLength(
      commentaryCount,
    );
    expect(projected.filter((message) => !isRecord(message.openclawStreamFallback))).toMatchObject(
      expected.slice(commentaryCount).map(({ text }) => ({ content: [{ type: "text", text }] })),
    );
    expect(await loadCliSessionContextEngineMessages({ sessionTarget: target })).toHaveLength(
      expected.length,
    );
  },
);

it("retains a held response across a warning, trailing thinking and later silent work", async () => {
  const { runParams, target, persist } = await transcriptFixture("derived-held");
  const collector = collectCliNativeReplies(runParams, "fixture-model");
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
    snapshot("held-a", "response-held", [{ type: "text", text: "Alpha." }]),
    snapshot("held-b", "response-held", [{ type: "text", text: "Beta." }]),
    snapshot("held-thinking", "response-held", [
      { type: "thinking", thinking: "Internal.", signature: "fixture" },
    ]),
    stop("end_turn"),
    { type: "system", subtype: "notification", key: "stop-hook-error" },
    finish("Alpha.Beta.", true),
  );
  expect(parser.getOutput()?.resumeCheckpointId).toBe("held-thinking");
  expect(parser.getOutput()?.finalNativeReplyId).toBe("held-b");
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
  await persist(
    resolveCliAssistantRows({
      output,
      finalMessageText: output.rawFinalText ?? output.text,
      cliSessionId: sessionId,
      nativeReplies: collector.replies.values(),
      sourceReplyWasDelivered: false,
    }),
  );
  const messages = await transcriptMessages(target);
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
